import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import { registerGameBrowse } from "../../src/tools/game-browse.js";
import { PakVirtualFS } from "../../src/pak/vfs.js";
import { buildTestPak } from "../pak/test-pak.js";

const root = mkdtempSync(join(tmpdir(), "emcp-gb-"));
const data = join(root, "game", "addons", "data");
mkdirSync(data, { recursive: true });
writeFileSync(join(data, "data.pak"), buildTestPak([{ path: "Prefabs/Vehicles/Bus.et", content: "Vehicle {\n}\n", compress: false }]));
PakVirtualFS.invalidate();
afterAll(() => {
  PakVirtualFS.invalidate();
  rmSync(root, { recursive: true, force: true });
});

type Handler = (a: Record<string, unknown>) => Promise<{ content: { text: string }[] }>;
let browse!: Handler;
registerGameBrowse({ registerTool: (_n: string, _d: unknown, h: Handler) => { browse = h; } } as unknown as McpServer, { gamePath: join(root, "game") } as Config);

describe("game_browse", () => {
  it.skipIf(process.platform !== "win32")("lists packed files the same for equivalent relative paths", async () => {
    for (const path of ["Prefabs/Vehicles", "./Prefabs/Vehicles", ".\\Prefabs\\Vehicles"]) {
      expect((await browse({ path })).content[0].text, path).toMatch(/Bus\.et/);
    }
    for (const [pattern, hit] of [["*.et", true], [".et", true], ["*bus*", true], ["B*s.et", true], ["Bus.et", true], ["*Arland*", false], ["*.e", false], ["Bus*us.et", false], [".*", false]] as const) {
      expect(/Bus\.et/.test((await browse({ path: "Prefabs/Vehicles", pattern })).content[0].text), pattern).toBe(hit);
    }
    for (const path of ["", "."]) {
      expect((await browse({ path })).content[0].text, path).toMatch(/Prefabs\//);
    }
  });
});
