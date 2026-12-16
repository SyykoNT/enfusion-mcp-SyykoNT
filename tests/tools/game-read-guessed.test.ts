import { describe, it, expect } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { rmSync } from "../helpers/rm-tree.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadConfig } from "../../src/config.js";
import { registerGameRead } from "../../src/tools/game-read.js";

const GUESSED: [string, string][] = [
  ["Prefabs/Vehicles/Wheeled/Wheeled_Base.et", "Prefabs/Vehicles/Core/Wheeled_Base.et"],
  ["Scripts/Game/UserActions/SCR_CompartmentUserAction.c", "scripts/GameCode/UserAction/SCR_CompartmentUserAction.c"],
  ["scripts/Game/UserActions/SCR_CompartmentUserAction.c", "scripts/GameCode/UserAction/SCR_CompartmentUserAction.c"],
  ["Scripts/Game/Campaign/SCR_CampaignMilitaryBaseComponent.c", "scripts/Game/Components/Locations/SCR_CampaignMilitaryBaseComponent.c"],
  ["Scripts/Game/Camera/CharacterCamera1stPersonVehicle.c", "scripts/Game/Character/Cameras/FirstPerson/CharacterCamera1stPersonVehicle.c"],
  ["Scripts/Game/Components/SCR_CompartmentAccessComponent.c", "scripts/Game/Vehicle/SCR_CompartmentAccessComponent.c"],
  ["Scripts/Game/Character/SCR_ChimeraCharacter.c", "scripts/GameCode/Character/SCR_ChimeraCharacter.c"],
  ["Scripts/Game/Entities/Character/SCR_ChimeraCharacter.c", "scripts/GameCode/Character/SCR_ChimeraCharacter.c"],
  ["Scripts/Game/SCR_ChimeraCharacter.c", "scripts/GameCode/Character/SCR_ChimeraCharacter.c"],
  ["Scripts/Game/GameMode/SCR_CampaignMilitaryBaseManager.c", "scripts/Game/Campaign/SCR_CampaignMilitaryBaseManager.c"],
  ["Prefabs/World/Game/MapEntity_Everon.et", "Prefabs/World/Game/Eden/MapEntity_Everon.et"],
  ["Prefabs/Vehicles/Core/Configs/Actions/ToggleHandBrakeFromInsideAction.conf", "Prefabs/Vehicles/Core/Configs/ToggleHandBrakeFromInsideAction.conf"],
  ["Scripts/Game/AI/Waypoints/SCR_TimedWaypoint.c", "scripts/Game/AI/Group/SCR_TimedWaypoint.c"],
  ["Scripts/Game/VON/Menu/SCR_VONMenu.c", "scripts/Game/VON/SCR_VONMenu.c"],
  ["Scripts/Game/Utilities/SCR_WorldTools.c", "scripts/Game/Global/SCR_WorldTools.c"],
  ["SCR_ChimeraCharacter", "scripts/GameCode/Character/SCR_ChimeraCharacter.c"],
  ["SCR_AIActionBase", "scripts/Game/AI/Behavior/SCR_AIAction.c"],
  ["SCR_ChimeraCharacterClass", "scripts/GameCode/Character/SCR_ChimeraCharacter.c"],
  ["{0000000000000000}SCR_AIActionBase", "scripts/Game/AI/Behavior/SCR_AIAction.c"],
  ["scr_aiactionbase", "scripts/Game/AI/Behavior/SCR_AIAction.c"],
  ["{E604D15366D985DF}configs/ResourceTypes/HEADLESS/TextureUI.conf", "Configs/System/ResourceTypes/HEADLESS/TextureUI.conf"],
  ["System", "scripts/Core/generated/System/System.c"],
  ["Particles", "scripts/Core/generated/Visual/Particles.c"],
  ["{3A5B3356978039E8}", "Configs/System/ResourceTypes/HEADLESS/MeshObjectCommon.conf"],
  ["{ACEFA05B746C8798}", "UI/Imagesets/debugUI.imageset"],
  ["SCR_ResourcePlayerControllerInventoryComponentClass", "scripts/Game/Components/Sandbox/SCR_ResourcePlayerControllerInventoryComponent.c"],
];

const config = loadConfig();
let read!: (a: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>;
registerGameRead({ registerTool: (_n: string, _d: unknown, h: typeof read) => { read = h; } } as unknown as McpServer, config);

describe.skipIf(!existsSync(join(config.gamePath, "addons")))("game_read on guessed paths in the installed game", () => {
  it.each(GUESSED)("serves %s as %s", async (asked, meant) => {
    const r = await read({ path: asked, limit: 1 });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text.split("\n")[0]).toMatch(new RegExp(`^// "${asked.replace(/[{}]/g, "\\$&")}" not found; serving ${meant} \\(`, "i"));
  }, 120_000);

  it("names the DLC that ships its own copy, and reads a GUID only the DLC has", async (ctx) => {
    if (!existsSync(join(config.gamePath, "addons", "rally"))) return ctx.skip("RallyDLC is not installed");
    expect((await read({ path: "Prefabs/AI/SCR_AIWorld.et" })).content[0].text).toContain('RallyDLC, loaded only for addons that depend on it, also ships this path: read it with addon "RallyDLC"');
    const dlc = (await read({ path: "{D67ACFCE830D349D}" })).content[0].text;
    expect(dlc).toContain("(from RallyDLC, vanilla) {D67ACFCE830D349D}");
  }, 120_000);

  it("does not call an addon's modded copy of a script the declaration of a class", async () => {
    const addon = mkdtempSync(join(tmpdir(), "emcp-move-"));
    mkdirSync(join(addon, "scripts", "Game", "AI", "Behavior"), { recursive: true });
    writeFileSync(join(addon, "addon.gproj"), 'GameProject {\n ID "Move"\n GUID "4D4D4D4D4D4D4D4D"\n}\n');
    writeFileSync(join(addon, "scripts", "Game", "AI", "Behavior", "SCR_AIAction.c"), "modded class SCR_AIAction {}\n");
    try {
      const r = await read({ path: "SCR_AIActionBase", addon });
      expect(r.content[0].text).not.toContain("declares that class");
    } finally {
      rmSync(addon, { recursive: true, force: true });
    }
  }, 120_000);

  it("refuses a class two scripts declare, and a script that lacks the class after an unknown GUID", async () => {
    const two = await read({ path: "GraphNode" });
    expect(two.isError).toBe(true);
    expect(two.content[0].text).toMatch(/Nearest:[\s\S]*scripts\/GameLib\/generated\/Graph\/GraphNode\.c/i);
    expect(two.content[0].text).toMatch(/scripts\/Game\/generated\/Graph\/GraphNode\.c/i);
    expect((await read({ path: "{0000000000000000}SCR_AIAction" })).isError).toBe(true);
  }, 120_000);

  it("serves a class declared in a file of another name with addon vanilla too", async () => {
    const r = await read({ path: "SCR_AIActionBase", addon: "vanilla", limit: 1 });
    expect(r.content[0].text.split("\n")[0]).toMatch(/^\/\/ "SCR_AIActionBase" not found; serving scripts\/Game\/AI\/Behavior\/SCR_AIAction\.c \(/i);
  }, 120_000);
});
