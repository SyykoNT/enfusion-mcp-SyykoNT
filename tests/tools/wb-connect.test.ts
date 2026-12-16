import { describe, it, expect, vi, afterAll } from "vitest";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const home = mkdtempSync(join(tmpdir(), "emcp-wbc-home-"));
process.env.USERPROFILE = process.env.HOME = home;
afterAll(() => rmSync(home, { recursive: true, force: true }));

const { WorkbenchClient } = await import("../../src/workbench/client.js");
const { registerWbConnect } = await import("../../src/tools/wb-connect.js");
const { ownedRecords, OWN_IMAGE } = await import("../helpers/own-workbench.js");
const { pidInstanceFile } = await import("../../src/utils/instances.js");

const bundled = fileURLToPath(new URL("../../mod/Scripts/WorkbenchGame/EnfusionMCP", import.meta.url));
const LISTEN = "  TCP    0.0.0.0:5775           0.0.0.0:0              LISTENING       4321\r\n";
type Reply = { isError?: boolean; content: { text: string }[] };

function connect(gproj?: string, host = "127.0.0.1", record: "own" | "manual" | "foreign" = "own") {
  const client = new WorkbenchClient(host, 5775);
  client.ping = async () => true;
  client.builtinStatus = async () => ({});
  client.call = (async () => ({ mode: "edit", message: "ok" })) as typeof client.call;
  const netstat = vi.fn(async () => LISTEN);
  client.worldProbe = { netstat, titles: async () => ({ unavailable: "not reached" }) };
  client.ownerProbe = {
    platform: "win32",
    proc: async () => ({ pid: 4321, ppid: 1, cmd: `ArmaReforgerWorkbenchSteamDiag.exe${gproj ? ` -gproj "${gproj}"` : ""}`, created: 1, exe: OWN_IMAGE }),
    owner: { pid: process.pid, created: 1 },
    listeners: async () => JSON.stringify({ LocalAddress: "0.0.0.0", LocalPort: 5775, OwningProcess: 4321 }),
    root: record === "manual" ? join(home, "no-records") : ownedRecords(4321, 5775, 1),
  };
  if (record === "foreign") {
    const file = pidInstanceFile(client.ownerProbe.root!, 4321);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), profile: "other" }));
  }
  let description = "";
  let tool!: () => Promise<Reply>;
  registerWbConnect({ registerTool: (_n: string, d: { description: string }, h: () => Promise<Reply>) => { description = d.description; tool = h; } } as unknown as McpServer, client);
  const listeners = vi.spyOn(client.ownerProbe, "listeners");
  return { run: () => tool(), description, listeners, client };
}

function addonWithHandlers(opts: { stale?: boolean; missing?: boolean; none?: boolean } = {}) {
  const addon = mkdtempSync(join(tmpdir(), "emcp-wbc-"));
  writeFileSync(join(addon, "addon.gproj"), `GameProject {\n ID "A"\n GUID "4444444444444444"\n}\n`);
  const dir = join(addon, "Scripts", "WorkbenchGame", "EnfusionMCP");
  mkdirSync(dir, { recursive: true });
  if (!opts.none) cpSync(bundled, dir, { recursive: true });
  if (opts.stale) writeFileSync(join(dir, "EMCP_WB_Clipboard.c"), "// old\n");
  if (opts.missing) rmSync(join(dir, "EMCP_WB_Components.c"));
  return { addon, gproj: join(addon, "addon.gproj"), dir, cleanup: () => rmSync(addon, { recursive: true, force: true }) };
}
const snap = (dir: string) => readdirSync(dir).sort().map((f) => `${f}:${readFileSync(join(dir, f)).toString("base64")}`).join("|");

describe("wb_connect and the handlers of the port owner's project", () => {
  it("adds one line with the counts when the owner's addon has stale and missing handlers, and writes nothing", async () => {
    const a = addonWithHandlers({ stale: true, missing: true });
    const before = snap(a.dir);
    const r = await connect(a.gproj, "127.0.0.1", "manual").run();
    expect(r.isError).toBeUndefined();
    const text = r.content[0].text;
    expect(text).toContain(`Handlers in ${a.addon} differ from this MCP version (1 stale, 1 missing): run wb_handlers install with the user's OK, then restart Workbench.`);
    expect(text.match(/differ from this MCP version/g)).toHaveLength(1);
    expect(snap(a.dir)).toBe(before);
    a.cleanup();
  });

  it("reads no project from a Workbench on the port that this session does not own", async () => {
    const a = addonWithHandlers({ stale: true });
    expect((await connect(a.gproj, "127.0.0.1", "foreign").run()).content[0].text).not.toContain(a.addon);
    a.cleanup();
  });

  it("says nothing when the handlers are current", async () => {
    const a = addonWithHandlers();
    expect((await connect(a.gproj).run()).content[0].text).not.toContain("differ from this MCP version");
    a.cleanup();
  });

  it("says nothing when the owner's project is unknown, the addon has no handlers of its own, or the host is not local", async () => {
    const stale = addonWithHandlers({ stale: true });
    const none = addonWithHandlers({ none: true });
    const cases: [string, ReturnType<typeof connect>][] = [
      ["no -gproj", connect(undefined)],
      ["no handlers in the addon", connect(none.gproj)],
      ["non-local host", connect(stale.gproj, "192.0.2.1")],
    ];
    for (const [why, c] of cases) expect((await c.run()).content[0].text, why).not.toContain("differ from this MCP version");
    expect(cases[2][1].listeners).not.toHaveBeenCalled();
    stale.cleanup();
    none.cleanup();
  });

  it("reports the built-in status and stays connected when the handlers are not loaded", async () => {
    const { WorkbenchError } = await import("../../src/workbench/client.js");
    const c = connect(undefined, "127.0.0.1", "manual");
    c.client.builtinStatus = async () => ({ compiled: true, worldEditor: false });
    c.client.ping = async () => { throw new WorkbenchError("handlers not loaded in the Workbench on port 5775: test", "HANDLERS_ABSENT"); };
    const r = await c.run();
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain("**Workbench Connected**");
    expect(r.content[0].text).toContain("- **Scripts compiled:** yes");
    expect(r.content[0].text).toContain("- **World Editor:** not running");
    expect(r.content[0].text).toContain("handlers not loaded in the Workbench on port 5775: test");
  });

  it("is described in the tool description", () => {
    expect(connect().description).toMatch(/stale or missing handler scripts/);
  });
});
