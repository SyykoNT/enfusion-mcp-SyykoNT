import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { logger } from "../utils/logger.js";
import { allowedHosts, allowedOrigins, refusal } from "./checks.js";
import { loadToken } from "./token.js";

export const MAX_BODY_BYTES = 4 * 1024 * 1024;
export const MAX_SESSIONS = 32;
export const SESSION_IDLE_MS = 30 * 60 * 1000;
const SWEEP_EVERY_MS = 60 * 1000;

export interface Session {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  path: string;
  open: number;
  lastSeen: number;
}

export interface HttpOptions {
  port: number;
  createServer: (profile?: string) => McpServer;
  profiles?: ReadonlyMap<string, unknown>;
  tokenDir?: string;
  refusal?: string;
}

function reply(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
}

function rewrite(req: IncomingMessage, name: string, to: (value: string) => string): void {
  if (typeof req.headers[name] === "string") req.headers[name] = to(req.headers[name]);
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i].toLowerCase() === name) req.rawHeaders[i + 1] = to(req.rawHeaders[i + 1]);
  }
}

function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) return void chunks.push(chunk);
      chunks.length = 0;
      resolve(undefined);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export async function startHttpServer({ port, createServer, tokenDir, profiles, refusal: startupRefusal }: HttpOptions) {
  const token = await loadToken(tokenDir);
  const sessions = new Map<string, Session>();
  let pending = 0;
  let boundPort = port;

  const hold = (session: Session, res: ServerResponse) => {
    session.open++;
    res.once("close", () => {
      session.open--;
      session.lastSeen = Date.now();
    });
  };

  const open = async (req: IncomingMessage, res: ServerResponse, body: unknown, path: string, profile?: string) => {
    if (sessions.size + pending >= MAX_SESSIONS) return reply(res, 503, `Session limit of ${MAX_SESSIONS} reached`);
    pending++;
    let counted = true;
    const uncount = () => {
      if (counted) pending--;
      counted = false;
    };
    try {
      const server = createServer(profile);
      const session: Session = {
        server,
        path,
        transport: new StreamableHTTPServerTransport({
          sessionIdGenerator: randomUUID,
          enableDnsRebindingProtection: true,
          allowedHosts: allowedHosts(boundPort),
          allowedOrigins: allowedOrigins(boundPort),
          onsessioninitialized: (id) => {
            uncount();
            sessions.set(id, session);
          },
        }),
        open: 0,
        lastSeen: Date.now(),
      };
      session.transport.onclose = () => {
        if (session.transport.sessionId) sessions.delete(session.transport.sessionId);
      };
      hold(session, res);
      await server.connect(session.transport);
      if (res.destroyed) return void (await server.close());
      await session.transport.handleRequest(req, res, body);
      if (!session.transport.sessionId) await server.close();
    } finally {
      uncount();
    }
  };

  const refused = (req: IncomingMessage, res: ServerResponse): boolean => {
    const status = refusal(req, boundPort, token);
    if (status === 401) reply(res, 401, "Unauthorized", { "WWW-Authenticate": "Bearer" });
    else if (status) reply(res, status, "Forbidden");
    return status !== undefined;
  };

  const route = async (req: IncomingMessage, res: ServerResponse) => {
    if (refused(req, res)) return;
    if (startupRefusal !== undefined) {
      const bytes = await readBody(req);
      if (!bytes) return reply(res, 413, `Body larger than ${MAX_BODY_BYTES} bytes`);
      let id: unknown = null;
      try {
        id = (JSON.parse(bytes.toString("utf-8")) as { id?: unknown }).id ?? null;
      } catch {
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      return void res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: startupRefusal }, id }));
    }
    const path = req.url?.split("?")[0] ?? "";
    const mcp = /^\/mcp(?:\/([^/]+))?$/.exec(path);
    const profile = mcp?.[1];
    if (!mcp || (!profiles && profile !== undefined)) return reply(res, 404, "Not found");
    if (profiles && profile === undefined) {
      return reply(res, 404, req.headers["mcp-session-id"] === undefined ? "Pick a profile: /mcp/<name>" : "Session not found");
    }
    if (profiles && !profiles.has(profile!)) return reply(res, 404, "Unknown profile");
    if ((req.headersDistinct.accept?.length ?? 0) > 1) return reply(res, 406, "More than one Accept header");
    rewrite(req, "host", (value) => value.toLowerCase());
    rewrite(req, "accept", (value) => value.toLowerCase());

    const id = req.headers["mcp-session-id"];
    const session = typeof id === "string" ? sessions.get(id) : undefined;
    if (id !== undefined && session?.path !== path) return reply(res, 404, "Session not found");
    if (session) hold(session, res);

    if (req.method === "POST") {
      const types = req.headersDistinct["content-type"];
      if (types?.length !== 1 || types[0].split(";")[0].trim().toLowerCase() !== "application/json") {
        return reply(res, 415, "Content-Type must be application/json");
      }
      rewrite(req, "content-type", () => "application/json");
    }
    const bytes = await readBody(req);
    if (!bytes) return reply(res, 413, `Body larger than ${MAX_BODY_BYTES} bytes`);
    let body: unknown;
    if (req.method === "POST") {
      try {
        body = JSON.parse(bytes.toString("utf-8"));
      } catch {
        return reply(res, 400, "Parse error: Invalid JSON");
      }
    }
    if (session) {
      if (sessions.get(id as string) !== session) return reply(res, 404, "Session not found");
      return session.transport.handleRequest(req, res, body);
    }
    if (req.method !== "POST" || !isInitializeRequest(body)) return reply(res, 400, "Mcp-Session-Id header is required");
    await open(req, res, body, path, profile);
  };

  const handle = (req: IncomingMessage, res: ServerResponse) => {
    route(req, res).catch((e: unknown) => {
      logger.error(`HTTP request failed: ${e instanceof Error ? e.message : String(e)}`);
      if (res.headersSent) res.destroy();
      else reply(res, 500, "Internal server error");
    });
  };
  const http = createHttpServer({ requireHostHeader: false }, handle);
  http.on("checkContinue", (req: IncomingMessage, res: ServerResponse) => {
    if (refused(req, res)) return;
    res.writeContinue();
    handle(req, res);
  });
  http.on("checkExpectation", (req: IncomingMessage, res: ServerResponse) => {
    if (!refused(req, res)) reply(res, 417, "Expectation not supported");
  });
  http.maxHeadersCount = 0;
  await new Promise<void>((resolve, reject) => {
    const failed = (e: NodeJS.ErrnoException) =>
      reject(new Error(`HTTP port ${port} is not available (${e.code}). Not starting; no stdio fallback runs.`));
    http.once("error", failed);
    http.listen(port, "127.0.0.1", () => {
      http.off("error", failed);
      resolve();
    });
  });
  boundPort = (http.address() as AddressInfo).port;

  const sweep = async (now: number = Date.now()) => {
    const idle = [...sessions.values()].filter((s) => s.open === 0 && now - s.lastSeen >= SESSION_IDLE_MS);
    await Promise.all(idle.map((s) => s.server.close()));
  };
  const timer = setInterval(() => void sweep().catch((e: Error) => logger.warn(`HTTP idle sweep failed: ${e.message}`)), SWEEP_EVERY_MS);
  timer.unref();

  return {
    http,
    port: boundPort,
    sessions,
    sweep,
    async close(): Promise<void> {
      clearInterval(timer);
      await Promise.all([...sessions.values()].map((s) => s.server.close()));
      http.closeAllConnections();
      await new Promise((resolve) => http.close(resolve));
    },
  };
}
