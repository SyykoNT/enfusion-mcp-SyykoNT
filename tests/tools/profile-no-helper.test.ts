import { createServer, type Server } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";

const helpers = vi.hoisted(() => ({ netstat: 0, watcher: 0, process: 0 }));
vi.mock("../../src/utils/process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  netstat: async () => (helpers.netstat++, ""),
  processInfoAsync: async () => (helpers.process++, undefined),
}));
vi.mock("../../src/watchdog/wb-watch.js", async (orig) => ({
  ...(await orig<typeof import("../../src/watchdog/wb-watch.js")>()),
  startWatcher: () => (helpers.watcher++, 1),
}));

const { WorkbenchClient } = await import("../../src/workbench/client.js");
const { registerWbConnect } = await import("../../src/tools/wb-connect.js");

const int32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeInt32LE(n);
  return b;
};
const text = (s: string) => Buffer.concat([int32(Buffer.byteLength(s)), Buffer.from(s)]);

let server: Server;
let port = 0;
const asked: string[] = [];
beforeAll(async () => {
  server = createServer((s) => {
    s.on("data", (d) => {
      asked.push(d.toString("utf-8"));
      s.end(Buffer.concat([text("Ok"), text(JSON.stringify({ status: "ok", mode: "edit" }))]));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = (server.address() as { port: number }).port;
});
afterAll(() => new Promise<void>((done) => server.close(() => done())));

async function connect(profile: string | undefined) {
  const client = new WorkbenchClient("127.0.0.1", port, { profile, autoWatch: true, workbenchPath: "x" } as Config);
  const check = vi.fn(client.watchCheck);
  client.watchCheck = check;
  client.ownerProbe = { platform: "win32", proc: async () => (helpers.process++, undefined), listeners: async () => (helpers.netstat++, "") };
  let run!: () => Promise<{ content: { text: string }[] }>;
  registerWbConnect({ registerTool: (_n: string, _d: unknown, h: typeof run) => (run = h) } as unknown as McpServer, client);
  const reply = (await run()).content[0].text;
  await new Promise((done) => setTimeout(done, 50));
  return { reply, check };
}

describe("wb_connect starts no helper under a profile", () => {
  it("neither ping starts the watch check, and no netstat, process read or watcher starts", async () => {
    const t = await connect("a");
    expect(t.reply).toContain("Workbench Connected");
    expect(asked.filter((a) => a.includes("EMCP_WB_Ping")).length).toBe(2);
    expect(t.check).not.toHaveBeenCalled();
    expect(helpers).toEqual({ netstat: 0, watcher: 0, process: 0 });
  });

  it("without a profile the same send path does start the watch check", async () => {
    expect((await connect(undefined)).check).toHaveBeenCalled();
  });
});
