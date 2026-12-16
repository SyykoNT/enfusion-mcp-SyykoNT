import { createServer, type Server } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WorkbenchClient } from "../../src/workbench/client.js";
import { registerWbReload, reloadScripts } from "../../src/tools/wb-reload.js";

const OWNER = 111;
const OTHER = 999;
let server: Server | undefined;
afterEach(() => void server?.close());

async function setup() {
  const got: string[] = [];
  const peers = new Map<number, number>();
  server = createServer({ allowHalfOpen: true }, (socket) => {
    peers.set(socket.remotePort!, OTHER);
    socket.on("error", () => {});
    socket.on("data", (d) => got.push(d.toString("latin1")));
    socket.on("end", () => socket.end());
  });
  await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  const client = new WorkbenchClient("127.0.0.1", port);
  client.ownerProbe = {
    platform: "win32",
    listeners: async () => "",
    proc: async (pid) => ({ pid, ppid: 1, cmd: "x.exe", created: 5 }),
    connection: async (c) => JSON.stringify([{ LocalAddress: c.address, LocalPort: c.port, RemoteAddress: c.peerAddress, RemotePort: c.peerPort, OwningProcess: peers.get(c.peerPort) }]),
  };
  client.portOwnerInfo = async () => ({ pid: OWNER, created: 5, owned: true });
  client.watcherAnswers = () => true;
  client.probeMode = async () => "edit";
  client.worldProbe = { netstat: async () => `  TCP    0.0.0.0:${port}    0.0.0.0:0    LISTENING    ${OWNER}\r\n`, titles: async () => ({ wins: [{ cls: "Qt683QWindowIcon", text: "World Editor - A/Worlds/W.ent" }] }) };
  client.reloadProbe = { ...client.reloadProbe, logsRoot: () => mkdtempSync(join(tmpdir(), "emcp-bound-")), processes: async () => [], sleep: async () => {} };
  return { client, got };
}

describe("a reload is held to the Workbench read as the port's owner", () => {
  it("the tuning server's reload sends nothing to another process on the port", async () => {
    const { client, got } = await setup();
    await expect(reloadScripts(client)).rejects.toThrow();
    expect(got).toEqual([]);
  });

  it("wb_reload sends nothing to another process on the port", async () => {
    const { client, got } = await setup();
    let handler!: (a: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>;
    registerWbReload({ registerTool: (_n: string, _d: unknown, h: typeof handler) => void (handler = h) } as unknown as McpServer, client);
    const r = await handler({ target: "scripts", force: false });
    expect(r.isError).toBe(true);
    expect(got).toEqual([]);
  });
});
