import { describe, it, expect, vi, afterEach } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createServer, type AddressInfo, type Server } from "node:net";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tempDir } from "./helpers.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const children: { child: ChildProcess; exit: Promise<number | null> }[] = [];
let holder: Server | undefined;
afterEach(async () => {
  await Promise.all(children.splice(0).map(({ child, exit }) => (child.kill(), exit)));
  holder?.close();
  holder = undefined;
});

function run(extra: Record<string, string>) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("ENFUSION_")));
  const home = tempDir();
  Object.assign(env, { USERPROFILE: home, HOME: home, ENFUSION_WB_AUTOWATCH: "off", ...extra });
  const child = spawn(process.execPath, [join(root, "dist", "index.js")], { cwd: root, env });
  const out = { stderr: "", stdout: "" };
  child.stderr!.on("data", (d) => (out.stderr += d));
  child.stdout!.on("data", (d) => (out.stdout += d));
  const exit = new Promise<number | null>((resolve) => child.on("close", resolve));
  children.push({ child, exit });
  return { out, exit, env };
}
const configDump = (env: NodeJS.ProcessEnv) =>
  execFileSync(
    process.execPath,
    ["--input-type=module", "-e",
      `import { format } from "node:util";
const { loadConfig } = await import(${JSON.stringify(pathToFileURL(join(root, "dist", "config.js")).href)});
process.stdout.write(format("[enfusion-mcp] DEBUG: Config loaded", { ...loadConfig(), toolset: "all" }) + "\\n");`],
    { cwd: root, env: { ...env, ENFUSION_MCP_DEBUG: "" }, encoding: "utf-8" }
  );
const until = (out: { stderr: string }, text: string) => vi.waitFor(() => expect(out.stderr).toContain(text), { timeout: 20_000 });
const listen = () =>
  new Promise<number>((resolve) => {
    holder = createServer().listen(0, "127.0.0.1", () => resolve((holder!.address() as AddressInfo).port));
  });
const freePort = async () => {
  const port = await listen();
  await new Promise((done) => holder!.close(done));
  holder = undefined;
  return port;
};
const BAD_PORT = '[enfusion-mcp] WARN: ENFUSION_WORKBENCH_PORT "invalid" is not a port from 1 to 65535; ignored.\n';

describe("what an HTTP start writes to stderr", () => {
  const REFUSED = { ENFUSION_WORKBENCH_LANE: "W9", ENFUSION_WORKBENCH_PORT: "invalid" };
  const REFUSAL =
    "[enfusion-mcp] ERROR: The server's config could not be loaded: a lane, lanes file, port or profile setting was refused. " +
    "Set in the environment: ENFUSION_WORKBENCH_LANE, ENFUSION_WORKBENCH_PORT. " +
    "For one Workbench, remove ENFUSION_WORKBENCH_LANE, ENFUSION_LANES_FILE and ENFUSION_WORKBENCH_PORT from this server's settings, " +
    'give every profile "lane": "W1" with no lanes file or unset ENFUSION_PROFILES_FILE, then restart the MCP.\n';

  it("a refused host config prints the refusal alone, not the warning before it", async () => {
    const { out } = run({ ENFUSION_HTTP_PORT: String(await freePort()), ...REFUSED });
    await until(out, "restart the MCP.\n");
    expect(out.stderr).toBe(REFUSAL);
    expect(out.stdout).toBe("");
  }, 30_000);

  it("a refused host config with the port in use exits 1 with the config refusal", async () => {
    const { out, exit } = run({ ENFUSION_HTTP_PORT: String(await listen()), ...REFUSED });
    expect(await exit).toBe(1);
    expect(out.stderr).toBe(REFUSAL);
  }, 30_000);

  it("a port in use with debug logging on prints the port refusal alone", async () => {
    const port = await listen();
    const { out, exit } = run({ ENFUSION_HTTP_PORT: String(port), ENFUSION_MCP_DEBUG: "1" });
    expect(await exit).toBe(1);
    expect(out.stderr.replace("EACCES", "EADDRINUSE")).toBe(
      `[enfusion-mcp] ERROR: HTTP port ${port} is not available (EADDRINUSE). Not starting; no stdio fallback runs.\n`
    );
    expect(out.stdout).toBe("");
  }, 30_000);

  it("a good start writes the held debug lines once it listens, then the started line", async () => {
    const port = await freePort();
    const { out, env } = run({ ENFUSION_HTTP_PORT: String(port), ENFUSION_MCP_DEBUG: "1" });
    await until(out, `started on http://127.0.0.1:${port}/mcp\n`);
    expect(out.stderr).toBe(`${configDump(env)}[enfusion-mcp] enfusion-mcp HTTP server started on http://127.0.0.1:${port}/mcp\n`);
  }, 30_000);
});

describe("stdio holds no line", () => {
  it.each<[string, Record<string, string>, string]>([
    ["and a lane", { ENFUSION_WORKBENCH_LANE: "W1" }, BAD_PORT],
    ["and no lane", {}, ""],
  ])("an invalid ENFUSION_WORKBENCH_PORT %s: the lines of 918f077", async (_n, extra, warning) => {
    const { out } = run({ ENFUSION_WORKBENCH_PORT: "invalid", ...extra });
    await until(out, "server started\n");
    expect(out.stderr).toBe(`${warning}[enfusion-mcp] enfusion-mcp server started\n`);
    expect(out.stdout).toBe("");
  }, 30_000);
});
