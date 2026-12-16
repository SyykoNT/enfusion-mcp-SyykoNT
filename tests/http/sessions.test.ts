import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { request, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { MAX_BODY_BYTES, MAX_SESSIONS, SESSION_IDLE_MS, startHttpServer } from "../../src/http/server.js";
import { SearchEngine } from "../../src/index/search-engine.js";
import { PatternLibrary } from "../../src/patterns/loader.js";
import { registerTools } from "../../src/server.js";
import { loadConfig } from "../../src/config.js";
import { initialize, send, tempDir } from "./helpers.js";

const bare = () => new McpServer({ name: "test", version: "0" });
const withTools = () => {
  const server = bare();
  registerTools(server, loadConfig());
  return server;
};

let running: Awaited<ReturnType<typeof startHttpServer>> | undefined;
async function start(createServer: () => McpServer = bare) {
  const tokenDir = tempDir();
  const server = (running = await startHttpServer({ port: 0, createServer, tokenDir }));
  const token = readFileSync(join(tokenDir, "http-token"), "utf-8");
  const raw = (options?: Parameters<typeof send>[2]) => send(server.port, token, options);
  const connect = async () => {
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    const client = new Client({ name: "test", version: "0" });
    await client.connect(transport);
    return { client, transport };
  };
  const session = async () => {
    const res = await raw();
    const id = res.headers["mcp-session-id"] as string;
    await vi.waitFor(() => expect(server.sessions.get(id)!.open).toBe(0));
    return id;
  };
  return { server, token, raw, connect, session };
}
afterEach(async () => {
  await running?.close();
  running = undefined;
  vi.restoreAllMocks();
});

const list = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" });

async function finds(client: Client) {
  const found = await client.callTool({ name: "api_search", arguments: { query: "SCR_BaseGameMode" } });
  expect((found.content as { text: string }[])[0].text).toMatch(/^## SCR_BaseGameMode$/m);
}

describe("HTTP sessions", () => {
  it("serves two clients at once with every tool, from one loaded index and pattern library", async () => {
    const load = vi.spyOn(SearchEngine.prototype as any, "load");
    const patterns = vi.spyOn(PatternLibrary.prototype as any, "load");
    const { server, connect } = await start(withTools);

    const stdio = new Client({ name: "test", version: "0" });
    const [near, far] = InMemoryTransport.createLinkedPair();
    await withTools().connect(far);
    await stdio.connect(near);
    const names = (await stdio.listTools()).tools.map((t) => t.name).sort();
    expect(names).toContain("api_search");

    const [a, b] = await Promise.all([connect(), connect()]);
    expect(a.transport.sessionId).toBeTruthy();
    expect(a.transport.sessionId).not.toBe(b.transport.sessionId);
    expect(server.sessions.size).toBe(2);
    for (const { client } of [a, b]) {
      expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(names);
      await finds(client);
    }
    expect(load).toHaveBeenCalledTimes(1);
    expect(patterns).toHaveBeenCalledTimes(1);

    await a.transport.terminateSession();
    await a.client.close();
    expect(server.sessions.size).toBe(1);
    await finds(b.client);
    await b.client.close();
    await stdio.close();
  }, 60_000);

  it("routes by session id: unknown 404, none 400, DELETE closes", async () => {
    const createServer = vi.fn(bare);
    const { server, raw, session } = await start(createServer);
    expect((await raw({ body: list })).status).toBe(400);
    expect((await raw({ method: "GET" })).status).toBe(400);
    expect((await raw({ method: "DELETE" })).status).toBe(400);
    expect(createServer).not.toHaveBeenCalled();
    expect((await raw({ body: list, headers: { "mcp-session-id": "nope" } })).status).toBe(404);
    expect((await raw({ headers: { "mcp-session-id": "nope" } })).status).toBe(404);
    const id = await session();
    expect((await raw({ method: "DELETE", headers: { "mcp-session-id": id } })).status).toBe(200);
    expect(server.sessions.size).toBe(0);
    expect((await raw({ body: list, headers: { "mcp-session-id": id } })).status).toBe(404);
  });

  it("caps the body of every method, and the session lives on", async () => {
    const { server, raw, connect } = await start(withTools);
    const { client, transport } = await connect();
    const body = Buffer.alloc(MAX_BODY_BYTES + 1, " ");
    for (const method of ["DELETE", "GET", "PUT"]) {
      const headers = { "mcp-session-id": transport.sessionId!, "Content-Length": String(body.length) };
      expect([method, (await raw({ method, headers, body })).status]).toEqual([method, 413]);
    }
    expect(server.sessions.size).toBe(1);
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
    await client.close();
  }, 60_000);

  it("keeps a session whose request body is still arriving", async () => {
    const { server, token, session } = await start();
    const id = await session();
    const held = server.sessions.get(id)!;
    held.lastSeen = 0;
    const received = new Promise((resolve) => server.http.once("request", resolve));
    const req = request({
      host: "127.0.0.1",
      port: server.port,
      method: "POST",
      path: "/mcp",
      agent: false,
      headers: {
        Connection: "keep-alive",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "Content-Length": String(list.length),
        "mcp-session-id": id,
      },
    });
    const status = new Promise<number>((resolve, reject) => {
      req.on("response", (res) => res.resume().on("end", () => resolve(res.statusCode!)));
      req.on("error", reject);
    });
    req.write(list.slice(0, 10));
    await received;
    await server.sweep(Date.now() + 10 * SESSION_IDLE_MS);
    expect(server.sessions.get(id)).toBe(held);
    req.end(list.slice(10));
    expect(await status).toBe(200);
    await vi.waitFor(() => expect(held.open).toBe(0));
    expect(server.sessions.get(id)).toBe(held);
    await server.sweep(held.lastSeen + SESSION_IDLE_MS);
    expect(server.sessions.size).toBe(0);
  });

  it("keeps nothing of an initialize the SDK refuses", async () => {
    const made: McpServer[] = [];
    const { server, raw } = await start(() => (made.push(bare()), made[0]));
    expect((await raw({ headers: { Accept: "application/json" } })).status).toBe(406);
    expect(server.sessions.size).toBe(0);
    await vi.waitFor(() => expect(made[0].isConnected()).toBe(false));
  });

  it(`refuses session ${MAX_SESSIONS + 1} with 503 and creates nothing`, async () => {
    const createServer = vi.fn(bare);
    const { server, raw, session } = await start(createServer);
    const ids: string[] = [];
    for (let i = 0; i < MAX_SESSIONS; i++) ids.push(await session());
    expect((await raw()).status).toBe(503);
    expect(createServer).toHaveBeenCalledTimes(MAX_SESSIONS);
    expect(server.sessions.size).toBe(MAX_SESSIONS);
    await raw({ method: "DELETE", headers: { "mcp-session-id": ids[0] } });
    expect((await raw()).status).toBe(200);
  });

  it("counts sessions still being initialized against the cap", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const createServer = vi.fn(() => {
      const server = bare();
      const connect = server.connect.bind(server);
      server.connect = async (transport) => {
        await gate;
        await connect(transport);
      };
      return server;
    });
    const { raw } = await start(createServer);
    const first = Array.from({ length: MAX_SESSIONS }, () => raw());
    await vi.waitFor(() => expect(createServer).toHaveBeenCalledTimes(MAX_SESSIONS));
    const extra = raw();
    const status = await Promise.race([extra.then((r) => r.status), new Promise((r) => setTimeout(() => r("held"), 2000))]);
    release();
    expect(status).toBe(503);
    expect((await Promise.all(first)).map((r) => r.status)).toEqual(Array(MAX_SESSIONS).fill(200));
  });

  it(`counts a session once from when it registers, with its initialize still pending: ${MAX_SESSIONS} fit and no more`, async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const handle = StreamableHTTPServerTransport.prototype.handleRequest;
    let held = false;
    const { server, raw, session } = await start();
    for (let i = 0; i < MAX_SESSIONS - 2; i++) await session();
    vi.spyOn(StreamableHTTPServerTransport.prototype, "handleRequest").mockImplementation(async function (this: StreamableHTTPServerTransport, ...args) {
      await handle.apply(this, args);
      if (!held) {
        held = true;
        await gate;
      }
    });
    const pending = raw();
    await vi.waitFor(() => expect(held).toBe(true));
    expect(server.sessions.size).toBe(MAX_SESSIONS - 1);
    expect((await raw()).status).toBe(200);
    expect((await raw()).status).toBe(503);
    release();
    expect((await pending).status).toBe(200);
  });

  it("keeps nothing of an initialize whose client left while the server was connecting", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let paused!: () => void;
    const connecting = new Promise<void>((resolve) => (paused = resolve));
    const made: McpServer[] = [];
    let connected = false;
    const dispatched = vi.spyOn(StreamableHTTPServerTransport.prototype, "handleRequest");
    const { server, token, raw } = await start(() => {
      const next = bare();
      if (!made.length) {
        const connect = next.connect.bind(next);
        next.connect = async (transport) => {
          paused();
          await gate;
          await connect(transport);
          connected = true;
        };
      }
      made.push(next);
      return next;
    });
    let res!: ServerResponse;
    let listeners = 0;
    server.http.once("request", (_req, response: ServerResponse) => {
      res = response;
      listeners = res.listenerCount("close");
    });
    const req = request({
      host: "127.0.0.1",
      port: server.port,
      method: "POST",
      path: "/mcp",
      agent: false,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    });
    req.on("error", () => {});
    req.end(initialize);
    await connecting;
    expect(res.listenerCount("close")).toBe(listeners + 1);
    const closed = new Promise((resolve) => res.once("close", resolve));
    req.destroy();
    await closed;
    release();
    await vi.waitFor(() => expect(connected && !made[0].isConnected()).toBe(true));
    expect(dispatched).not.toHaveBeenCalled();
    expect(server.sessions.size).toBe(0);
    for (let i = 0; i < MAX_SESSIONS; i++) expect((await raw()).status).toBe(200);
  });

  it("answers 404 to a request whose session is deleted while its body arrives", async () => {
    const { server, token, raw, session } = await start();
    const id = await session();
    const received = new Promise((resolve) => server.http.once("request", resolve));
    const req = request({
      host: "127.0.0.1",
      port: server.port,
      method: "POST",
      path: "/mcp",
      agent: false,
      headers: {
        Connection: "keep-alive",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "Content-Length": String(list.length),
        "mcp-session-id": id,
      },
    });
    const status = new Promise<number>((resolve, reject) => {
      req.on("response", (res) => {
        resolve(res.statusCode!);
        res.destroy();
      });
      req.on("error", reject);
    });
    req.write(list.slice(0, 10));
    await received;
    expect((await raw({ method: "DELETE", headers: { "mcp-session-id": id } })).status).toBe(200);
    req.end(list.slice(10));
    expect(await status).toBe(404);
  });

  it("closes a session idle for the limit, not before", async () => {
    const { server, raw, session } = await start();
    const id = await session();
    const { lastSeen } = server.sessions.get(id)!;
    await server.sweep(lastSeen + SESSION_IDLE_MS - 1);
    expect(server.sessions.size).toBe(1);
    await server.sweep(lastSeen + SESSION_IDLE_MS);
    expect(server.sessions.size).toBe(0);
    expect((await raw({ body: list, headers: { "mcp-session-id": id } })).status).toBe(404);
  });

  it("counts the idle time from the last request", async () => {
    const { server, raw, session } = await start();
    const id = await session();
    server.sessions.get(id)!.lastSeen = 0;
    await raw({ body: list, headers: { "mcp-session-id": id } });
    await server.sweep(Date.now());
    expect(server.sessions.size).toBe(1);
  });

  it("counts the idle time of a new session from the end of its initialize", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const { server, session } = await start(() => {
      const made = bare();
      const connect = made.connect.bind(made);
      made.connect = async (transport) => {
        await connect(transport);
        now.mockReturnValue(5_000);
      };
      return made;
    });
    expect(server.sessions.get(await session())!.lastSeen).toBe(5_000);
  });

  it("keeps a session with an open GET stream, however old", async () => {
    const { server, connect } = await start();
    const { client, transport } = await connect();
    const session = server.sessions.get(transport.sessionId!)!;
    await vi.waitFor(() => {
      expect((session.transport as any)._webStandardTransport._streamMapping.has("_GET_stream")).toBe(true);
      expect(session.open).toBe(1);
    });
    await server.sweep(Date.now() + 10 * SESSION_IDLE_MS);
    expect(server.sessions.size).toBe(1);
    await client.close();
    await vi.waitFor(() => expect(session.open).toBe(0));
    await server.sweep(Date.now() + SESSION_IDLE_MS);
    expect(server.sessions.size).toBe(0);
  });
});
