import { afterEach, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import { registerCaptureViewport } from "../../src/tools/capture-viewport.js";
import { registerScriptErrors } from "../../src/tools/script-errors.js";
import { registerWbEditorTools } from "../../src/tools/wb-editor.js";
import { encodePng } from "../../src/utils/png.js";
import type { WorkbenchClient } from "../../src/workbench/client.js";
import { rmSync } from "../helpers/rm-tree.js";
import { FOLDER, harness } from "./reload-harness.js";

vi.mock("../../src/workbench/status.js", async (original) => ({
  ...await original<typeof import("../../src/workbench/status.js")>(),
  formatConnectionStatus: () => "\n\n---\n`Workbench: fixture`",
}));
vi.mock("../../src/utils/held-files.js", async (original) => ({
  ...await original<typeof import("../../src/utils/held-files.js")>(),
  holdBelow: async (home: string, parts: string[]) => {
    const dir = join(home, ...parts);
    mkdirSync(dir, { recursive: true });
    return { dir, held: { release: async () => {} } };
  },
  createIn: async (_held: unknown, dir: string, name: string, bytes: Buffer) => {
    writeFileSync(join(dir, name), bytes, { flag: "wx" });
    return true;
  },
  removeIn: async (_held: unknown, dir: string, name: string) => {
    unlinkSync(join(dir, name));
    return "removed";
  },
}));
vi.mock("node:crypto", async (original) => ({
  ...await original<typeof import("node:crypto")>(),
  randomBytes: (size: number) => Buffer.alloc(size, 0xab),
}));

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("matches legacy replies from the pinned base byte for byte", async () => {
  const good = harness().finishes();
  const bad = harness({ reloadNotSent: true });
  roots.push(good.root, bad.root, dirname(good.state.world.absPath as string), dirname(bad.state.world.absPath as string));
  vi.spyOn(Date, "now").mockReturnValue(new Date(2026, 10, 29, 14, 45, 1, 389).getTime());
  const playGood = await good.play();
  bad.state.world.worldPath = "";
  const playBad = await bad.play(false);

  const temp = mkdtempSync(join(tmpdir(), "emcp-legacy-goldens-"));
  roots.push(temp);
  const root = join(temp, "case");
  mkdirSync(root);
  const calls = new Map<string, (input: unknown) => Promise<unknown>>();
  const server = { registerTool: (name: string, _desc: unknown, run: (input: unknown) => Promise<unknown>) => calls.set(name, run) } as unknown as McpServer;
  const empty = {} as Config;
  registerWbEditorTools(server, good.client, empty);
  good.state.mode = "play";
  const stopGood = await calls.get("wb_stop")!({});
  good.state.mode = "edit";
  const stopBad = await calls.get("wb_stop")!({});
  const log = join(root, "script-errors.log");
  writeFileSync(log, "06:00:59.022 SCRIPT (E): fixture runtime error\n");
  registerScriptErrors(server, { projectPath: root } as Config);
  const scriptGood = await calls.get("script_errors")!({ logPath: log, sessions: 1, limit: 15, frames: 5 });
  const scriptBad = await calls.get("script_errors")!({ logPath: log + ".missing", sessions: 1 });

  const home = join(root, ".enfusion-mcp");
  const png = encodePng({ width: 1, height: 1, data: Buffer.from([1, 2, 3, 255]) });
  let foreign = false;
  const screenshot = {
    blockingDialog: async () => undefined,
    port: 5775,
    call: (async (_api: string, p: { path: string }) => {
      writeFileSync(p.path, png);
      return { status: "ok" };
    }) as WorkbenchClient["call"],
  };
  vi.spyOn(performance, "now").mockReturnValue(50);
  registerCaptureViewport(server, { workbenchHost: "localhost" }, screenshot, {
    ownership: async () => ({ state: foreign ? "foreign" : "owned" }),
    home, now: () => new Date("2026-11-29T11:22:33.045Z"),
    clock: () => 0, sleep: async () => {}, suffix: () => "0123456789abcdef0123456789abcdef",
  });
  const captureGood = await calls.get("capture_viewport")!({ maxDimension: 1600 });
  foreign = true;
  const captureBad = await calls.get("capture_viewport")!({ maxDimension: 1600 });
  const laneHome = join(temp, "lane", ".enfusion-mcp");
  const laneCall = vi.fn(async () => { throw new Error("unexpected screenshot"); });
  const laneOwnership = vi.fn(async () => ({ state: "owned" as const }));
  registerCaptureViewport(server, { workbenchHost: "localhost", lane: "W2" }, { port: 5776, call: laneCall, blockingDialog: async () => undefined }, {
    home: laneHome, ownership: laneOwnership,
  });
  const captureLaneBad = await calls.get("capture_viewport")!({ maxDimension: 1600 });
  expect(laneCall).not.toHaveBeenCalled();
  expect(laneOwnership).not.toHaveBeenCalled();
  expect(existsSync(laneHome)).toBe(false);
  const reloadGood = await harnessReload(good.root + "-again");
  const reloadBad = await bad.reload();
  const actual = JSON.stringify({ playGood, playBad, stopGood, stopBad, scriptGood, scriptBad, captureGood, captureBad, captureLaneBad, reloadGood, reloadBad }, null, 2)
    .replaceAll(JSON.stringify(root).slice(1, -1), "<fixture>")
    .replaceAll(JSON.stringify(join(bad.root, FOLDER)).slice(1, -1), "<fixture-log>")
    .replaceAll("\\\\.enfusion-mcp\\\\captures\\\\", "/.enfusion-mcp/captures/")
    .replaceAll("\\\\script-errors", "/script-errors");
  const fixtures = new URL("./fixtures/ex3-base-replies.json", import.meta.url);
  expect(actual).toBe(JSON.stringify(JSON.parse(readFileSync(fixtures, "utf8")), null, 2));
});

async function harnessReload(root: string) {
  mkdirSync(root);
  const h = harness({ root }).finishes();
  roots.push(h.root, dirname(h.state.world.absPath as string));
  return h.reload();
}
