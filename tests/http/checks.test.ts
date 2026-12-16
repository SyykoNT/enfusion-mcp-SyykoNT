import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { MAX_BODY_BYTES, startHttpServer } from "../../src/http/server.js";
import { parseHttpPort } from "../../src/http/checks.js";
import { send, tempDir, initialize } from "./helpers.js";

describe("parseHttpPort", () => {
  it.each(["0", "65536", "abc", "57 90", "1e3", "0x50", "-1", "5790.5", "   "])("refuses %j", (value) => {
    expect(() => parseHttpPort(value)).toThrow(/^ENFUSION_HTTP_PORT is not a port from 1 to 65535\. Not starting; no stdio fallback runs\.$/);
  });
  it.each([["1", 1], ["65535", 65535], [" 5790 ", 5790]])("accepts %j", (value, port) => {
    expect(parseHttpPort(value)).toBe(port);
  });
});

describe("HTTP listener and request checks", () => {
  const createServer = vi.fn(() => new McpServer({ name: "test", version: "0" }));
  const logged: string[] = [];
  const replies: string[] = [];
  let server: Awaited<ReturnType<typeof startHttpServer>>;
  let token: string;
  let port: number;

  beforeAll(async () => {
    for (const method of ["error", "warn", "log"] as const) {
      vi.spyOn(console, method).mockImplementation((...args) => void logged.push(args.join(" ")));
    }
    const tokenDir = tempDir();
    server = await startHttpServer({ port: 0, createServer, tokenDir });
    token = readFileSync(join(tokenDir, "http-token"), "utf-8");
    port = server.port;
  });
  afterAll(async () => {
    await server.close();
    vi.restoreAllMocks();
  });

  const ask = async (options: Parameters<typeof send>[2] = {}) => {
    const res = await send(port, token, options);
    replies.push(JSON.stringify(res.headers) + res.body);
    return res;
  };
  const refused = async (status: number, options: Parameters<typeof send>[2]) => {
    createServer.mockClear();
    const res = await ask(options);
    expect(res.status).toBe(status);
    expect(createServer).not.toHaveBeenCalled();
    return res;
  };

  it("listens on 127.0.0.1 only", () => {
    expect((server.http.address() as AddressInfo).address).toBe("127.0.0.1");
  });

  it("lets a right Host and token through, with or without an own Origin", async () => {
    for (const headers of [
      {},
      { Host: `localhost:${port}` },
      { Host: `LocalHost:${port}` },
      { Origin: `http://127.0.0.1:${port}` },
      { Origin: `http://localhost:${port}` },
    ]) {
      const res = await ask({ headers });
      expect([headers, res.status]).toEqual([headers, 200]);
      expect(res.headers["mcp-session-id"]).toBeTruthy();
    }
  });

  it("also turns on the SDK transport's DNS rebinding protection", () => {
    const transport = [...server.sessions.values()][0].transport as any;
    expect(transport._webStandardTransport._enableDnsRebindingProtection).toBe(true);
    expect(transport._webStandardTransport._allowedHosts).toEqual([`127.0.0.1:${port}`, `localhost:${port}`]);
  });

  it("refuses a foreign Host with 403", async () => {
    for (const Host of [`evil.example:${port}`, `127.0.0.1:${port + 1}`, "127.0.0.1", `[::1]:${port}`]) {
      await refused(403, { headers: { Host } });
    }
  });

  it("refuses a request with no Host with 403", async () => {
    createServer.mockClear();
    const head = await new Promise<string>((resolve, reject) => {
      const socket = connect(port, "127.0.0.1", () =>
        socket.write(
          `POST /mcp HTTP/1.1\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`
        )
      );
      let text = "";
      socket.setEncoding("utf-8");
      socket.on("data", (chunk) => (text += chunk));
      socket.on("end", () => resolve(text));
      socket.on("error", reject);
    });
    expect(head.split("\r\n")[0]).toBe("HTTP/1.1 403 Forbidden");
    expect(head).toContain('"message":"Forbidden"');
    expect(createServer).not.toHaveBeenCalled();
  });

  it("checks Host before the token", async () => {
    await refused(403, { headers: { Host: `evil.example:${port}`, Authorization: undefined } });
  });

  it("refuses a foreign Origin with 403", async () => {
    for (const Origin of ["http://evil.example", "null", `https://127.0.0.1:${port}`, `http://127.0.0.1:${port + 1}`, `http://127.0.0.1:${port}/`]) {
      await refused(403, { headers: { Origin } });
    }
  });

  it("checks Origin before the token", async () => {
    await refused(403, { headers: { Origin: "http://evil.example", Authorization: "Bearer wrong" } });
  });

  it("refuses a missing or wrong token with 401 and WWW-Authenticate", async () => {
    const wrong = (token[0] === "A" ? "B" : "A") + token.slice(1);
    for (const Authorization of [
      undefined,
      "Bearer wrong",
      `Bearer ${wrong}`,
      `Basic ${token}`,
      `bearer ${token}`,
      `Bearer  ${token}`,
      `Bearer ${token} x`,
      token,
    ]) {
      const res = await refused(401, { headers: { Authorization } });
      expect(res.headers["www-authenticate"]).toBe("Bearer");
    }
  });

  it("refuses before it routes or reads: unknown path and oversize body without a token are 401", async () => {
    await refused(401, { path: "/other", headers: { Authorization: undefined } });
    await refused(401, { body: Buffer.alloc(MAX_BODY_BYTES + 1), headers: { Authorization: undefined } });
  });

  const received = async (name: string, options: Parameters<typeof send>[2], status: number) => {
    let values: string[] | undefined;
    server.http.once("request", (req) => (values = req.headersDistinct[name]));
    await refused(status, options);
    return values;
  };
  const later = () => ({ "mcp-session-id": "nope" });
  const oversize = () => Buffer.alloc(MAX_BODY_BYTES + 1, " ");

  it("refuses two Host fields with 403, whichever comes first", async () => {
    const own = `127.0.0.1:${port}`;
    const foreign = `evil.example:${port}`;
    for (const Host of [[own, foreign], [foreign, own], [own, own]]) {
      expect(await received("host", { headers: { Host, ...later() }, body: oversize() }, 403)).toEqual(Host);
    }
  });

  it("refuses two Origin fields with 403, whichever comes first", async () => {
    const own = `http://127.0.0.1:${port}`;
    for (const Origin of [[own, "http://evil.example"], ["http://evil.example", own], [own, own]]) {
      expect(await received("origin", { headers: { Origin, ...later() }, body: oversize() }, 403)).toEqual(Origin);
    }
  });

  it("refuses two Authorization fields with 401, whichever comes first", async () => {
    const right = `Bearer ${token}`;
    for (const Authorization of [[right, "Bearer wrong"], ["Bearer wrong", right], [right, right]]) {
      const options = { headers: { Authorization, ...later() }, body: oversize() };
      expect(await received("authorization", options, 401)).toEqual(Authorization);
    }
  });

  it("checks repeated fields in the order Host, Origin, token", async () => {
    const Origin = ["http://evil.example", "http://evil.example"];
    const Authorization = ["Bearer wrong", "Bearer wrong"];
    await refused(403, { headers: { Host: [`127.0.0.1:${port}`, "a"], Authorization } });
    await refused(403, { headers: { Origin, Authorization } });
  });

  it("refuses two Content-Type fields with 415, whichever comes first", async () => {
    for (const type of [
      ["application/json", "text/plain"],
      ["text/plain", "application/json"],
      ["application/json", "application/json"],
    ]) {
      expect(await received("content-type", { headers: { "Content-Type": type } }, 415)).toEqual(type);
    }
  });

  it("refuses two Accept fields with 406 and does not join them", async () => {
    for (const Accept of [
      ["application/json", "text/event-stream"],
      ["application/json, text/event-stream", "text/plain"],
      ["text/plain", "application/json, text/event-stream"],
    ]) {
      expect(await received("accept", { headers: { Accept } }, 406)).toEqual(Accept);
    }
  });

  const byHand = (fields: [string, string][], body?: string) =>
    new Promise<string>((resolve, reject) => {
      const socket = connect(port, "127.0.0.1", () =>
        socket.write(`POST /mcp HTTP/1.1\r\n${fields.map(([name, value]) => `${name}: ${value}\r\n`).join("")}\r\n`)
      );
      let text = "";
      let sent = false;
      socket.setEncoding("utf-8");
      socket.setTimeout(3000, () => socket.destroy(new Error(`no complete reply: ${JSON.stringify(text)}`)));
      socket.on("data", (chunk) => {
        text += chunk;
        if (body !== undefined && !sent && text.startsWith("HTTP/1.1 100 ")) {
          sent = true;
          socket.write(body);
        }
        if (sent && text.endsWith("\n\n")) socket.end();
      });
      socket.on("end", () => resolve(text));
      socket.on("error", reject);
    });
  const right = (): [string, string][] => [
    ["Host", `127.0.0.1:${port}`],
    ["Authorization", `Bearer ${token}`],
    ["Content-Type", "application/json"],
    ["Accept", "application/json, text/event-stream"],
    ["Content-Length", String(initialize.length)],
    ["Connection", "close"],
  ];
  const statusOf = (text: string) => Number(text.split(" ")[1]);

  it("sees a repeated field sent after 2000 others", async () => {
    const filler = Array.from({ length: 2000 }, (): [string, string] => ["x", ""]);
    for (const [name, value, status] of [
      ["Host", "evil.example", 403],
      ["Origin", "http://evil.example", 403],
      ["Authorization", "Bearer wrong", 401],
      ["Content-Type", "text/plain", 415],
      ["Accept", "text/plain", 406],
    ] as const) {
      createServer.mockClear();
      const first: [string, string][] = name === "Origin" ? [["Origin", `http://127.0.0.1:${port}`]] : [];
      const text = await byHand([...first, ...right(), ...filler, [name, value]]);
      expect([name, statusOf(text)]).toEqual([name, status]);
      expect(createServer).not.toHaveBeenCalled();
    }
  });

  it("leaves headers over Node's byte limit to Node's 431", async () => {
    createServer.mockClear();
    const text = await byHand([...right(), ["x", "a".repeat(17_000)]]);
    expect(statusOf(text)).toBe(431);
    expect(createServer).not.toHaveBeenCalled();
  });

  const expecting = (expect_: string, change: Record<string, string | undefined> = {}) =>
    [...right(), ["Expect", expect_] as [string, string]].flatMap(([name, value]): [string, string][] => {
      const next = name in change ? change[name] : value;
      return next === undefined ? [] : [[name, next]];
    });

  it("checks Host and token before it answers another Expect with 417", async () => {
    for (const [change, status] of [
      [{ Host: "evil.example" }, 403],
      [{ Authorization: undefined }, 401],
      [{}, 417],
    ] as const) {
      createServer.mockClear();
      const text = await byHand(expecting("foo", change));
      expect([change, statusOf(text)]).toEqual([change, status]);
      expect(createServer).not.toHaveBeenCalled();
    }
  });

  it("refuses before 100 Continue and reads no body", async () => {
    for (const [change, status] of [
      [{ Host: "evil.example" }, 403],
      [{ Authorization: undefined }, 401],
    ] as const) {
      createServer.mockClear();
      const text = await byHand(expecting("100-continue", change));
      expect([change, statusOf(text)]).toEqual([change, status]);
      expect(text).not.toContain("100 Continue");
      expect(createServer).not.toHaveBeenCalled();
    }
  });

  it("takes a list holding 100-continue as 100-continue, after the same checks", async () => {
    const text = await byHand(expecting("100-continue, foo"), initialize);
    expect(text.startsWith("HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\n")).toBe(true);
    expect(statusOf(await byHand(expecting("100-continue, foo", { Authorization: undefined })))).toBe(401);
  });

  it("sends 100 Continue and then takes a right initialize", async () => {
    const text = await byHand(expecting("100-continue"), initialize);
    expect(text.startsWith("HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\n")).toBe(true);
    expect(text).toMatch(/\r\nmcp-session-id: \S+\r\n/i);
    expect(text).toContain('"protocolVersion"');
  });

  it("answers an unknown path with 404 before it looks at Accept", async () => {
    const Accept = ["application/json", "text/event-stream"];
    await refused(404, { method: "GET", path: "/other", headers: { Accept } });
    await refused(406, { method: "GET", headers: { Accept } });
  });

  it("finds no session for two mcp-session-id fields, even twice the right one", async () => {
    const id = (await ask()).headers["mcp-session-id"] as string;
    await refused(404, { headers: { "mcp-session-id": [id, id] } });
  });

  it("refuses two MCP-Protocol-Version fields on a session", async () => {
    const id = (await ask()).headers["mcp-session-id"] as string;
    const version = "2025-06-18";
    const res = await ask({
      headers: { "mcp-session-id": id, "mcp-protocol-version": [version, version] },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    expect(res.status).toBe(400);
    expect(res.body).toContain("Unsupported protocol version");
  });

  it("serves /mcp only", async () => {
    for (const path of ["/other", "/", "/mcp/", "/MCP"]) await refused(404, { path });
  });

  const padded = (bytes: number) => initialize + " ".repeat(bytes - initialize.length);

  it("takes a body of exactly the cap", async () => {
    expect((await ask({ body: padded(MAX_BODY_BYTES) })).status).toBe(200);
  });

  it("refuses a larger body with 413 and no Connection: close", async () => {
    const res = await refused(413, { body: padded(MAX_BODY_BYTES + 1) });
    expect(res.headers.connection).not.toBe("close");
  });

  it("refuses a larger body that declares no length", async () => {
    createServer.mockClear();
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        { host: "127.0.0.1", port, method: "POST", path: "/mcp", agent: false, headers: { connection: "keep-alive", authorization: `Bearer ${token}`, "content-type": "application/json" } },
        (res) => {
          res.resume();
          resolve(res.statusCode!);
        }
      );
      req.on("error", reject);
      const chunk = Buffer.alloc(1024 * 1024, " ");
      for (let i = 0; i < 5; i++) req.write(chunk);
      req.end();
    });
    expect(status).toBe(413);
    expect(createServer).not.toHaveBeenCalled();
  });

  it("compares the media type, not a substring", async () => {
    for (const type of ["text/plain; x=application/json", "text/plain", undefined]) {
      await refused(415, { headers: { "Content-Type": type } });
    }
    expect((await ask({ headers: { "Content-Type": "application/json ; charset=utf-8" } })).status).toBe(200);
  });

  it("takes a media type and an Accept in any letter case, which the SDK alone would refuse", async () => {
    for (const headers of [
      { "Content-Type": "Application/JSON; charset=utf-8" },
      { Accept: "Application/JSON, Text/Event-Stream" },
    ]) {
      const res = await ask({ headers });
      expect([headers, res.status]).toEqual([headers, 200]);
      expect(res.headers["mcp-session-id"]).toBeTruthy();
    }
  });

  it("answers invalid JSON with 400", async () => {
    await refused(400, { body: "{" });
  });

  it("puts the token in no log line and no reply", async () => {
    await ask({ headers: { "mcp-session-id": "nope" } });
    expect(replies.length).toBeGreaterThan(20);
    expect(replies.join("\n")).not.toContain(token);
    expect(logged.join("\n")).not.toContain(token);
  });
});
