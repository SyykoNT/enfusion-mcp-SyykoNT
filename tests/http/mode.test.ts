import { describe, it, expect, vi, afterEach } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Server } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { send, tempDir } from "./helpers.js";

const root = fileURLToPath(new URL("../..", import.meta.url));

function run(port: string, home = tempDir()) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("ENFUSION_")));
  Object.assign(env, { USERPROFILE: home, HOME: home, ENFUSION_HTTP_PORT: port, ENFUSION_WB_AUTOWATCH: "off" });
  const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], { cwd: root, env });
  const out = { stderr: "", stdout: "" };
  child.stderr!.on("data", (d) => (out.stderr += d));
  child.stdout!.on("data", (d) => (out.stdout += d));
  const exit = new Promise<number | null>((resolve) => child.on("close", resolve));
  children.push({ child, exit });
  return { child, out, exit, tokenFile: join(home, ".enfusion-mcp", "http-token") };
}
const children: { child: ChildProcess; exit: Promise<number | null> }[] = [];
let holder: Server | undefined;
afterEach(async () => {
  await Promise.all(children.splice(0).map(({ child, exit }) => (child.kill(), exit)));
  holder?.close();
  holder = undefined;
});

const hold = () =>
  new Promise<number>((resolve) => {
    holder = createServer().listen(0, "127.0.0.1", () => resolve((holder!.address() as AddressInfo).port));
  });

const lines = (text: string) => text.trim().split(/\r?\n/);

describe("mode selection", () => {
  const started = vi.fn(async () => ({}));
  const stdio = vi.fn();

  async function index(port: string | undefined) {
    vi.resetModules();
    vi.doMock("../../src/http/server.js", () => ({ startHttpServer: started }));
    vi.doMock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
      StdioServerTransport: class {
        constructor() {
          stdio();
        }
        async start() {}
        async close() {}
        async send() {}
      },
    }));
    vi.stubEnv("ENFUSION_HTTP_PORT", port);
    vi.spyOn(console, "error").mockImplementation(() => {});
    await import("../../src/index.js");
  }
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    started.mockClear();
    stdio.mockClear();
  });

  it.each([undefined, ""])("with ENFUSION_HTTP_PORT %j starts stdio and never calls the HTTP module", async (port) => {
    await index(port);
    expect(stdio).toHaveBeenCalledTimes(1);
    expect(started).not.toHaveBeenCalled();
  }, 60_000);

  it("set, starts HTTP without stdio, with a new server and config for each session", async () => {
    await index(" 5790 ");
    expect(stdio).not.toHaveBeenCalled();
    expect(started).toHaveBeenCalledTimes(1);
    const { port, createServer: factory } = (started.mock.calls[0] as any[])[0];
    expect(port).toBe(5790);
    const logger = await import("../../src/utils/logger.js");
    const debug = vi.spyOn(logger.logger, "debug");
    const [a, b] = [factory(), factory()];
    expect(a).not.toBe(b);
    expect(debug.mock.calls.filter(([m]) => m === "Config loaded")).toHaveLength(2);
  }, 60_000);

  it.each(["0", "65536", "abc", "57 90"])("with ENFUSION_HTTP_PORT %j exits 1 without listening", async (value) => {
    const { out, exit, tokenFile } = run(value);
    expect(await exit).toBe(1);
    expect(lines(out.stderr)).toEqual([
      "[enfusion-mcp] ERROR: ENFUSION_HTTP_PORT is not a port from 1 to 65535. Not starting; no stdio fallback runs.",
    ]);
    expect(out.stdout).toBe("");
    expect(existsSync(tokenFile)).toBe(false);
  }, 30_000);

  it("exits 1 within 10 s, with one line, when the port is held", async () => {
    const port = await hold();
    const began = Date.now();
    const { out, exit } = run(String(port));
    expect(await exit).toBe(1);
    expect(Date.now() - began).toBeLessThan(10_000);
    expect(lines(out.stderr)).toHaveLength(1);
    expect(lines(out.stderr)[0].replace("(EACCES)", "(EADDRINUSE)")).toBe(
      `[enfusion-mcp] ERROR: HTTP port ${port} is not available (EADDRINUSE). Not starting; no stdio fallback runs.`
    );
  }, 30_000);

  it("exits 1 naming a malformed token file", async () => {
    const home = tempDir();
    mkdirSync(join(home, ".enfusion-mcp"));
    writeFileSync(join(home, ".enfusion-mcp", "http-token"), "secret-but-short");
    const port = await hold();
    const { out, exit, tokenFile } = run(String(port), home);
    expect(await exit).toBe(1);
    expect(lines(out.stderr)).toEqual([
      `[enfusion-mcp] ERROR: HTTP token file "${tokenFile}" does not hold a token (43 base64url characters). Not starting.`,
    ]);
  }, 30_000);

  it("serves HTTP from the real entry point and never prints the token", async () => {
    const port = await hold();
    await new Promise((resolve) => holder!.close(resolve));
    holder = undefined;
    const { out, tokenFile } = run(String(port));
    await vi.waitFor(() => expect(out.stderr).toContain(`HTTP server started on http://127.0.0.1:${port}/mcp`), { timeout: 20_000 });
    const token = readFileSync(tokenFile, "utf-8");
    expect((await send(port, "wrong")).status).toBe(401);
    const res = await send(port, token);
    expect(res.status).toBe(200);
    expect(res.body).toContain('"enfusion-mcp"');
    expect(res.body).not.toContain(token);
    expect(out.stderr).not.toContain(token);
    expect(out.stdout).toBe("");
  }, 30_000);
});
