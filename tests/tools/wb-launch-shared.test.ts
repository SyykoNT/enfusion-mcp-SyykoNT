import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import { encodePascalString } from "../../src/workbench/protocol.js";

const home = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "emcp-shared-home-"));
  process.env.USERPROFILE = process.env.HOME = h;
  return h;
});

const { WorkbenchClient } = await import("../../src/workbench/client.js");
const { registerWbLaunch } = await import("../../src/tools/wb-launch.js");

const root = mkdtempSync(join(tmpdir(), "emcp-shared-"));
const addon = (name: string) => {
  mkdirSync(join(root, name), { recursive: true });
  writeFileSync(join(root, name, "addon.gproj"), `GameProject {\n ID "${name}"\n GUID "1111111111111111"\n}\n`);
  return join(root, name, "addon.gproj");
};
const open = addon("Open");
const other = addon("Other");

const sockets: Socket[] = [];
const api = createServer((s) => {
  sockets.push(s);
  s.on("error", () => {});
  s.once("data", () => s.end(Buffer.concat([encodePascalString("Ok"), encodePascalString('{"status":"ok","mode":"edit"}')])));
});
beforeAll(() => new Promise<void>((done) => api.listen(0, "127.0.0.1", done)));
afterAll(() => {
  for (const s of sockets) s.destroy();
  api.close();
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

function setup(lane: string | undefined) {
  const port = (api.address() as AddressInfo).port;
  const config = { ...(lane ? { lane } : {}), workbenchHost: "127.0.0.1", workbenchPort: port, projectPath: root } as Config;
  const client = new WorkbenchClient("127.0.0.1", port, config);
  client.ownerProbe = {
    platform: "win32",
    root: join(root, "no-records"),
    listeners: async () => JSON.stringify({ LocalAddress: "0.0.0.0", LocalPort: port, OwningProcess: 4321 }),
    proc: async () => ({ pid: 4321, ppid: 1, cmd: `ArmaReforgerWorkbenchSteamDiag.exe -gproj "${open}"`, created: 1 }),
  };
  const ensure = vi.spyOn(client, "ensureRunning");
  let launch!: (a: Record<string, unknown>) => Promise<{ isError?: boolean; content: { text: string }[] }>;
  registerWbLaunch({ registerTool: (n: string, _d: unknown, h: typeof launch) => { if (n === "wb_launch") launch = h; } } as unknown as McpServer, config, client);
  const line = `Workbench PID 4321 answers NET API port ${port}: project ${open}, not owned: no launch record (not started by wb_launch).`;
  return { config, ensure, launch, line };
}

describe.each([undefined, "W1"])("lane %j with a hand-started Workbench on the port", (lane) => {
  it("shares it for the same project, saying who answers", async () => {
    const s = setup(lane);
    const r = await s.launch({ gprojPath: open });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text.split("\n\n---")[0]).toBe(`**Workbench Already Running**: NET API is responding. All \`wb_*\` tools are available.\n\n${s.line}`);
    expect(s.ensure).not.toHaveBeenCalled();
    expect([s.config.defaultMod, existsSync(join(root, "Open", "Scripts"))]).toEqual(["Open", false]);
  });

  it("refuses another project, starting and writing nothing", async () => {
    const s = setup(lane);
    const r = await s.launch({ gprojPath: other });
    expect(r.isError).toBe(true);
    expect(r.content[0].text.replace(/\n\nCause: .*/, "").split("\n\n---")[0]).toBe(
      `Refused: ${s.line} You asked for ${other}. Nothing was started or written and that Workbench is left running: ` +
        "close it or ask whoever uses it, then call wb_launch again."
    );
    expect(s.ensure).not.toHaveBeenCalled();
    expect([s.config.defaultMod, existsSync(join(root, "Other", "Scripts"))]).toEqual([undefined, false]);
  });
});
