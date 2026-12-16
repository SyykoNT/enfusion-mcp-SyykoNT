import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import { WorkbenchError, type WorkbenchClient } from "../../src/workbench/client.js";
import { myGamesDir } from "../../src/utils/game-paths.js";
import { registerWbEntityDuplicate } from "../../src/tools/wb-entity-duplicate.js";

const root = mkdtempSync(join(tmpdir(), "emcp-wbdup-"));
process.env.USERPROFILE = process.env.HOME = join(root, "home");
const projects = join(root, "projects");
const addon = (dir: string, guid: string) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "addon.gproj"), `GameProject {\n GUID "${guid}"\n}\n`);
};
addon(join(projects, "Coalition-Reforger-Framework"), "5EB3564A02CE294F");
addon(join(projects, "COALITION-Lobby"), "69EA43E490A50DBE");
const testAddon = join(root, "test-addons", "MCPParity");
addon(testAddon, "1111222233334444");
mkdirSync(join(root, "game", "addons", "data", "Prefabs"), { recursive: true });
writeFileSync(join(root, "game", "addons", "data", "Prefabs", "Src.et"), "GenericEntity {\n}\n");

const config = {
  projectPath: projects,
  gamePath: join(root, "game"),
  workbenchPath: join(root, "tools"),
  defaultMod: "Coalition-Reforger-Framework",
  protectedAddons: ["5EB3564A02CE294F", "69EA43E490A50DBE"],
} as Config;

type Result = { content: { text: string }[]; isError?: boolean };
const EXPORTED = 'GenericEntity : "{0123456789ABCDEF}Prefabs/Src.et" {\n components {\n  MeshObject "{1}" {\n   Object "{2222333344445555}Assets/Edited.xob"\n  }\n }\n}\n';
const client = {
  state: { connected: true, mode: "edit" },
  probeMode: vi.fn(async () => "edit"),
  call: vi.fn(async (method: string, p: Record<string, unknown> = {}) => {
    if (method === "EMCP_WB_Prefabs" && p.action === "createTemplate") {
      writeFileSync(String(p.templatePath), EXPORTED);
      writeFileSync(`${String(p.templatePath)}.meta`, 'MetaFileClass {\n Name "{AAAABBBBCCCCDDDD}Prefabs/X.et"\n}\n');
    }
    return { status: "ok" };
  }),
};
let handler: (a: Record<string, unknown>) => Promise<Result> = async () => ({ content: [] });
registerWbEntityDuplicate(
  { registerTool: (_n: string, _d: unknown, h: typeof handler) => (handler = h) } as unknown as McpServer,
  config,
  client as unknown as WorkbenchClient
);
const run = (args: Record<string, unknown>) => handler({ entityName: "Barrel_01", destPath: "Prefabs/Copy.et", replaceInScene: false, ...args });
const listing = () => readdirSync(root, { recursive: true }).map(String).sort();
const before = listing();

describe("wb_entity_duplicate write target", () => {
  it("refuses without a target even though ENFUSION_DEFAULT_MOD is set", async () => {
    const r = await run({});
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/^No target addon/);
  });

  it("refuses CRF and Lobby when protected", async () => {
    for (const modName of ["Coalition-Reforger-Framework", "COALITION-Lobby"]) {
      const r = await run({ modName });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/is protected \(ENFUSION_PROTECTED_ADDONS\)/);
    }
  });

  it("refuses a folder in the Workbench Workshop cache", async () => {
    const workshop = join(myGamesDir(), "ArmaReforgerWorkbench", "addons", "SomeMod");
    expect(workshop.startsWith(join(root, "home"))).toBe(true);
    addon(workshop, "5555666677778888");
    const r = await run({ projectPath: workshop });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/^Refused: .* is inside/);
    expect(readdirSync(workshop)).toEqual(["addon.gproj"]);
  });

  it("wrote nothing and made no Workbench call for the refusals", () => {
    expect(listing().filter((p) => !p.startsWith("home"))).toEqual(before);
    expect(client.probeMode).not.toHaveBeenCalled();
    expect(client.call).not.toHaveBeenCalled();
  });

  it("writes into an explicit test addon", async () => {
    const r = await run({ projectPath: testAddon });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain("**Prefab saved successfully**");
    expect(readFileSync(join(testAddon, "Prefabs", "Copy.et"), "utf-8")).toBe(EXPORTED);
    expect(client.call.mock.calls.map((c) => c[0])).toEqual(["EMCP_WB_Prefabs"]);
    expect(client.call.mock.calls[0][1]).toMatchObject({ action: "createTemplate", entityName: "Barrel_01" });
  });
});

describe("wb_entity_duplicate replace", () => {
  type Transform = { position?: string; rotation?: string; parent?: string; children?: string } | "throw";
  type Wb = { placedAs?: string; placedOn?: string; worlds?: string[]; createThrows?: WorkbenchError; count?: unknown; guards?: unknown; deleted?: (p: Record<string, unknown>) => unknown };
  const replace = async (dest: string, original: Transform, copy: Transform = original, wb: Wb = {}) => {
    const normal = client.call.getMockImplementation()!;
    const worlds = [...(wb.worlds ?? ["$T:W.ent", "$T:W.ent"])];
    client.call.mockClear();
    client.call.mockImplementation((async (method: string, p: Record<string, unknown> = {}) => {
      if (method === "EMCP_WB_EditorControl") return { status: "ok", worldPath: worlds.shift(), entityCount: "count" in wb ? wb.count : 5, guards: "guards" in wb ? wb.guards : 1 };
      if (method === "EMCP_WB_Layers") return { status: "ok", layerID: 2, layerPath: "Props" };
      if (method === "EMCP_WB_DeleteEntity") return wb.deleted ? wb.deleted(p) : { status: "ok", deletedName: p.name, keptName: p.keepName };
      if (method === "EMCP_WB_CreateEntity") {
        if (wb.createThrows) throw wb.createThrows;
        return { status: "ok", entityName: wb.placedAs ?? `${String(p.name)}`, layerPath: wb.placedOn ?? p.layerPath };
      }
      if (method === "EMCP_WB_ModifyEntity") {
        const t = p.name === "Barrel_01" ? original : p.name === (wb.placedAs ?? "Barrel_01_copy") ? copy : rotated;
        if (t === "throw") throw new WorkbenchError('a dialog blocks Workbench: "Reload world"', "TIMEOUT");
        return { status: "ok", properties: Object.entries(t).map(([name, value]) => ({ name, value })) };
      }
      return normal(method, p);
    }) as never);
    const r = await run({ projectPath: testAddon, destPath: `Prefabs/${dest}.et`, replaceInScene: true });
    client.call.mockImplementation(normal);
    const sent = client.call.mock.calls as unknown as [string, Record<string, unknown>][];
    return { r, sent, methods: sent.map(([m]) => m) };
  };
  const rotated = { position: "120 4.5 -80", rotation: "0 45 0", parent: "(none)", children: "0" };

  it("places the copy with the original's position, rotation and layer, and deletes the original only after both read the same", async () => {
    const good = await replace("At", rotated);
    expect(good.r.isError).toBeUndefined();
    expect(good.sent.find(([m]) => m === "EMCP_WB_CreateEntity")?.[1]).toMatchObject({ prefab: "{AAAABBBBCCCCDDDD}Prefabs/At.et", position: "120 4.5 -80", rotation: "0 45 0", layerPath: "Props" });
    expect(good.methods.indexOf("EMCP_WB_DeleteEntity")).toBeGreaterThan(good.methods.lastIndexOf("EMCP_WB_ModifyEntity"));
    expect(good.sent.find(([m]) => m === "EMCP_WB_DeleteEntity")?.[1]).toEqual({ name: "Barrel_01", keepName: "Barrel_01_copy", expectedWorld: "$T:W.ent", expectedPosition: "120 4.5 -80" });
    expect(good.r.content[0].text).toContain("Entity duplicated successfully");
    expect(good.methods.indexOf("EMCP_WB_ModifyEntity")).toBeLessThan(good.methods.indexOf("EMCP_WB_Prefabs"));
    expect(good.methods.indexOf("EMCP_WB_Layers")).toBeLessThan(good.methods.indexOf("EMCP_WB_Prefabs"));
  });

  it("reports success only when Workbench confirms it deleted the original and checked the copy", async () => {
    for (const [dest, deleted, why] of [
      ["Empty", () => ({}), "not confirmed"],
      ["Unchecked", (p: Record<string, unknown>) => ({ status: "ok", deletedName: p.name }), "not confirmed"],
      ["Refused", () => ({ status: "error", message: "Not deleted: 'Barrel_01_copy' is not in the world." }), "is not in the world"],
      ["Absent", () => ({ status: "error", message: "Entity not found: Barrel_01" }), "was not deleted by this call"],
    ] as [string, Wb["deleted"], string][]) {
      const r = (await replace(dest, rotated, rotated, { deleted })).r;
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain(why);
      expect(r.content[0].text).not.toContain("duplicated successfully");
    }
  });

  it("places nothing when the world read does not show the guarded delete (older handler scripts)", async () => {
    for (const [dest, wb] of [["NoCount", { count: undefined }], ["NoGuards", { guards: undefined }]] as [string, Wb][]) {
      const kept = await replace(dest, rotated, rotated, wb);
      expect(kept.r.isError).toBe(true);
      expect(kept.r.content[0].text).toContain("update them with wb_handlers");
      expect(kept.methods).not.toContain("EMCP_WB_CreateEntity");
    }
  });

  it("a truncated Ok to the placement says the copy may still be placed", async () => {
    const bare = Object.assign(new WorkbenchError("Workbench answered a bare Ok", "API_ERROR"), { bareOk: true });
    const kept = await replace("BareOk", rotated, rotated, { createThrows: bare });
    expect(kept.r.content[0].text).toContain("may still be placed");
    expect(kept.methods).not.toContain("EMCP_WB_DeleteEntity");
  });

  it("keeps the original when the copy does not stand where the original stands", async () => {
    for (const [dest, copy] of [["Lifted", { ...rotated, position: "120 61.2 -80" }], ["Turned", { ...rotated, rotation: "0 0 0" }], ["Lost", "throw"]] as const) {
      const kept = await replace(dest, rotated, copy);
      expect(kept.r.isError).toBe(true);
      expect(kept.r.content[0].text).toContain('"Barrel_01" was NOT deleted');
      expect(kept.methods).toContain("EMCP_WB_CreateEntity");
      expect(kept.methods).not.toContain("EMCP_WB_DeleteEntity");
    }
  });

  it("verifies the entity Workbench placed, on the original's layer, in the same world", async () => {
    const renamed = await replace("Renamed", rotated, { ...rotated, position: "0 0 0" }, { placedAs: "Barrel_01_copy1" });
    expect(renamed.sent.filter(([m]) => m === "EMCP_WB_ModifyEntity").map(([, p]) => p.name)).toEqual(["Barrel_01", "Barrel_01_copy1"]);
    expect(renamed.methods).not.toContain("EMCP_WB_DeleteEntity");
    for (const [dest, wb, why] of [
      ["OtherLayer", { placedOn: "Other" }, "not Props"],
      ["OtherWorld", { worlds: ["$T:W.ent", "$T:B.ent"] }, "now $T:B.ent"],
      ["LostPlace", { createThrows: new WorkbenchError("no answer", "TIMEOUT") }, "may still be placed"],
    ] as [string, Wb, string][]) {
      const kept = await replace(dest, rotated, rotated, wb);
      expect(kept.r.isError).toBe(true);
      expect(kept.r.content[0].text).toContain(why);
      expect(kept.r.content[0].text).toContain("was NOT deleted");
      expect(kept.methods).not.toContain("EMCP_WB_DeleteEntity");
    }
  });

  it("keeps the original, and places nothing, when its own transform is not read", async () => {
    const cases: [string, Transform, string][] = [
      ["Blocked", "throw", '"Reload world"'],
      ["Unread", { ...rotated, position: "(no value)" }, "could not be read"],
      ["Malformed", { ...rotated, position: "120 4..5 -80" }, "could not be read"],
      ["NoAngles", { position: "1 2 3", parent: "(none)" }, "could not be read"],
      ["Child", { ...rotated, parent: "Hangar" }, 'is a child of "Hangar"'],
      ["OldHandler", { position: "1 2 3", rotation: "0 0 0" }, "update them with wb_handlers"],
      ["Parent", { ...rotated, children: "2" }, "has 2 child entities"],
      ["NoChildCount", { position: "1 2 3", rotation: "0 0 0", parent: "(none)" }, "update them with wb_handlers"],
    ];
    for (const [dest, original, why] of cases) {
      const kept = await replace(dest, original);
      expect(kept.r.isError).toBe(true);
      expect(kept.r.content[0].text).toContain(why);
      expect(kept.r.content[0].text).toContain("was NOT deleted");
      expect(kept.methods).not.toContain("EMCP_WB_CreateEntity");
      expect(kept.methods).not.toContain("EMCP_WB_Prefabs");
      expect(kept.methods).not.toContain("EMCP_WB_DeleteEntity");
    }
  });

  it("a delete with no answer says it may still run", async () => {
    const normal = client.call.getMockImplementation()!;
    client.call.mockImplementation((async (method: string, p: Record<string, unknown> = {}) => {
      if (method === "EMCP_WB_DeleteEntity") throw new WorkbenchError("no answer", "TIMEOUT");
      if (method === "EMCP_WB_Layers") return { status: "ok", layerID: 0, layerPath: "default" };
      if (method === "EMCP_WB_EditorControl") return { status: "ok", worldPath: "$T:W.ent", entityCount: 5, guards: 1 };
      if (method === "EMCP_WB_CreateEntity") return { status: "ok", entityName: p.name, layerPath: p.layerPath };
      if (method === "EMCP_WB_ModifyEntity") return { status: "ok", properties: Object.entries(rotated).map(([name, value]) => ({ name, value })) };
      return normal(method, p);
    }) as never);
    const r = await run({ projectPath: testAddon, destPath: "Prefabs/Slow.et", replaceInScene: true });
    client.call.mockImplementation(normal);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("The delete may still run");
  });

  it("a refused delete connection says to check the original before deleting it", async () => {
    const kept = await replace("Cut", rotated, rotated, { deleted: () => { throw new WorkbenchError("connection refused", "CONNECTION_REFUSED"); } });
    expect(kept.r.isError).toBe(true);
    expect(kept.r.content[0].text).toContain('Check whether "Barrel_01" is still the entity you duplicated');
  });
});
