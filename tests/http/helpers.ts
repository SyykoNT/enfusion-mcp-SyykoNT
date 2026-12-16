import { request } from "node:http";
import { mkdtempSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

const made: string[] = [];
export const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "emcp-http-test-"));
  made.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

export const initialize = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } },
});

export interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export function send(
  port: number,
  token: string,
  { method = "POST", path = "/mcp", headers = {}, body = initialize as string | Buffer | undefined } = {} as {
    method?: string;
    path?: string;
    headers?: Record<string, string | string[] | undefined>;
    body?: string | Buffer;
  }
): Promise<Reply> {
  const all: Record<string, string | string[] | undefined> = {
    Connection: "keep-alive",
    Host: `127.0.0.1:${port}`,
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    ...headers,
  };
  const set = Object.fromEntries(Object.entries(all).filter(([, v]) => v !== undefined)) as Record<string, string | string[]>;
  const fields = Object.values(set).some(Array.isArray)
    ? Object.entries(set).flatMap(([name, value]) => [value].flat().flatMap((one) => [name, one]))
    : set;
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers: fields, agent: false }, (res) => {
      let text = "";
      res.setEncoding("utf-8");
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: text }));
    });
    req.on("error", reject);
    if (body !== undefined && (method === "POST" || set["Content-Length"])) req.write(body);
    req.end();
  });
}
