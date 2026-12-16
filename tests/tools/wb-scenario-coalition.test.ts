import { mkdtempSync, mkdirSync, writeFileSync, lstatSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../../src/config.js";
import { registerScenarioTools } from "../../src/tools/wb-scenario.js";
import type { WorkbenchClient } from "../../src/workbench/client.js";
import { rmSync } from "../helpers/rm-tree.js";

vi.mock("../../src/utils/held-files.js", async orig => ({
  ...await orig<typeof import("../../src/utils/held-files.js")>(),
  attributesOf: vi.fn(async (path: string) => lstatSync(path).isSymbolicLink() ? 0x400 : 0),
}));
vi.mock("node:child_process", async orig => ({
  ...await orig<typeof import("node:child_process")>(),
  execFileSync: () => "fixture\n",
}));

const req = { type: "coaMarker", side: "BLUFOR", dryRun: true, position: "1 2 3", markerText: "Alpha", briefingText: "Report" };
const lobbyGuid = "1111111111111111";
const prefabGuid = "2222222222222222";
const marker = "PrefabsMissionMaking/Markers/ObjectiveMarkers/NEW/BLUFOR_NewObjectiveMarker.et";
const layer = (path: string) => ({ path, layer: true, locked: false });
const fixed = {
  index: 0, count: 2, visited: 2, nullIndex: false, folders: [layer("_INIT"), layer("Mission/MARKERS")],
  lobby: [{ guid: lobbyGuid, name: "Lobby", position: "10 20 30" }],
};
let root: string;
let world: string;
let project: string;
let config: Config;
let info: Record<string, unknown>;
let scenes: unknown[];
let cap: unknown;
let camera: unknown;
let context: Record<string, unknown>;
const read = vi.fn(async (api: string, p: Record<string, unknown>) => {
  if (api === "EMCP_WB_EditorControl") return info;
  if (api === "EMCP_WB_GetCameraPos") return camera;
  if (p.action === "capabilities") return cap;
  return { ...info, complete: true, instanceToken: "1:2", numScenes: scenes.length, current: 0,
    scenes: scenes.map(s => ({ names: p.names ? ["Lobby", "BLUFOR_objective_1"] : [], ...s as object })), ...context };
});
const acquire = vi.fn(async () => ({ check: () => {}, read }));

function put(path: string, data: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

function call(args: Record<string, unknown>) {
  type Result = { isError?: boolean; content: { text: string }[] };
  let invoke!: (p: Record<string, unknown>) => Promise<Result>;
  const server = { registerTool: (_n: string, _d: unknown, h: typeof invoke) => { invoke = h; } } as unknown as McpServer;
  registerScenarioTools(server, { coalitionPreviewReader: acquire } as unknown as WorkbenchClient, config);
  return invoke(args);
}

beforeEach(() => {
  vi.clearAllMocks();
  root = mkdtempSync(join(tmpdir(), "coa-preview-"));
  project = join(root, "Preview");
  world = join(project, "Worlds", "Check.ent");
  const gproj = join(project, "addon.gproj");
  config = { coalitionTools: true, projectPath: root, launchedGproj: gproj, workbenchPath: join(root, "Tools"), gamePath: join(root, "Game") } as Config;
  put(gproj, 'GameProject {\n ID "Preview"\n GUID "AAAAAAAAAAAAAAAA"\n}\n');
  put(world, "SubScene {\n}\n");
  put(`${world}.meta`, 'MetaFileClass {\n Name "{3333333333333333}Worlds/Check.ent"\n}\n');
  put(join(project, "Worlds/Check_Layers/_INIT.layer"), `COA_Gamemode Lobby : "{${lobbyGuid}}Prefabs/Lobby/COA_Lobby.et" {\n coords 10 20 30\n}\n`);
  put(join(project, "Worlds/Check_Layers/MARKERS.layer"), "");
  put(join(root, "CRF/Tools/Validation/validate_mission.py"), "");
  mkdirSync(join(root, "COALITION-Lobby"));
  put(join(root, "CRF", marker), "COA_MissionMarker {\n}\n");
  put(join(root, "CRF", `${marker}.meta`), `MetaFileClass {\n Name "{${prefabGuid}}${marker}"\n}\n`);
  info = { status: "ok", worldPath: "$Preview:Worlds/Check.ent", absPath: world.replaceAll("\\", "/"), gameMode: false, prefabEditMode: false };
  cap = { status: "ok", capability: "coa-place-1" };
  camera = { status: "ok", position: "8 9 10" };
  context = {};
  scenes = [fixed];
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("registered Coalition preview", () => {
  it("reports the original live world fields, exact prefab, scene, free name, class and text without reading the camera", async () => {
    const r = await call(req);
    expect(r.isError).toBeUndefined();
    expect(JSON.parse(r.content[0].text)).toMatchObject({
      worldPath: info.worldPath, absPath: info.absPath, prefab: `{${prefabGuid}}${marker}`,
      source: expect.stringContaining("clone"), className: "COA_MissionMarker", name: "BLUFOR_objective_2", position: "1 2 3",
      requestedLayer: "MARKERS", resolvedLayer: "Mission/MARKERS", selectedScene: 0,
      props: { m_sDescription: "Alpha", m_sMissionMarkerDescription: "Report" }, message: "Preview only. Nothing was placed.",
    });
    expect(read.mock.calls.map(([api, p]) => [api, p.action])).toEqual([
      ["EMCP_WB_CoaPlace", "capabilities"], ["EMCP_WB_EditorControl", "worldInfo"],
      ["EMCP_WB_CoaPlace", "context"], ["EMCP_WB_CoaPlace", "context"],
    ]);
  });

  it("accepts numeric wire flags and preserves the exact bound world paths", async () => {
    Object.assign(info, { gameMode: 0, prefabEditMode: 0 });
    context.complete = 1;
    const folders = fixed.folders.map(f => ({ ...f, layer: 1, locked: 0 }));
    scenes = [{ ...fixed, nullIndex: 0, folders }];
    const r = await call(req);
    expect(r.isError).toBeUndefined();
    expect(JSON.parse(r.content[0].text)).toMatchObject({
      worldPath: info.worldPath, absPath: info.absPath, scenes: [{ nullIndex: false, folders: fixed.folders }],
    });
  });

  it.each([[undefined], [null], ["0"], ["false"], [2], [[]], [1]])("refuses a missing, malformed, or true worldInfo flag: %o", async value => {
    for (const key of ["gameMode", "prefabEditMode"]) {
      read.mockClear();
      info[key] = value;
      expect((await call(req)).isError).toBe(true);
      expect(read.mock.calls.map(([api, p]) => [api, p.action])).toEqual([
        ["EMCP_WB_CoaPlace", "capabilities"], ["EMCP_WB_EditorControl", "worldInfo"],
      ]);
      info[key] = false;
    }
  });

  it.each([[undefined], [null], ["0"], ["1"], ["false"], [2], [[]]])("refuses malformed flags anywhere in context: %o", async value => {
    for (const key of ["complete", "gameMode", "prefabEditMode"]) {
      context = { [key]: value };
      expect((await call(req)).isError).toBe(true);
    }
    context = {};
    scenes = [{ ...fixed, nullIndex: value }];
    expect((await call(req)).isError).toBe(true);
    for (const key of ["layer", "locked"]) {
      scenes = [{ ...fixed, folders: [layer("_INIT"), { ...layer("MARKERS"), [key]: value }] }];
      expect((await call(req)).isError).toBe(true);
    }
  });

  it("refuses valid numeric flags when they report an unsafe state", async () => {
    for (const override of [{ complete: 0 }, { gameMode: 1 }, { prefabEditMode: 1 }]) {
      context = override;
      expect((await call(req)).isError).toBe(true);
    }
    context = {};
    for (const override of [{ nullIndex: 1 }, { folders: [layer("_INIT"), { ...layer("MARKERS"), locked: 1 }] },
      { folders: [layer("_INIT"), { ...layer("MARKERS"), layer: 0 }] }]) {
      scenes = [{ ...fixed, ...override }];
      expect((await call(req)).isError).toBe(true);
    }
  });

  it.each([
    ["coaSpawn", { side: "CIV", kind: "msp" }, "COALITION-Lobby", "SpawnPoints/SpawnPoints/Vehicles/CIV_MSP.et", "SPAWNPOINTS", "CIVILIAN_msp_1"],
    ["coaTaskAnchor", { entityName: "Task_Start" }, "CRF", "Systems/TaskCreator/CRF_task_empty.et", "OBJECTIVES", "Task_Start"],
  ] as const)("previews %s from its specified copy", async (type, extra, copy, suffix, wanted, name) => {
    const prefab = `PrefabsMissionMaking/${suffix}`;
    put(join(root, copy, prefab), "GenericEntity {\n}\n");
    put(join(root, copy, `${prefab}.meta`), `MetaFileClass {\n Name "{4444444444444444}${prefab}"\n}\n`);
    put(join(project, `Worlds/Check_Layers/${wanted}.layer`), "");
    scenes = [{ ...fixed, folders: [...fixed.folders, layer(wanted)] }];
    const r = await call({ type, dryRun: true, position: "1 2 3", ...extra });
    expect(r.isError).toBeUndefined();
    expect(JSON.parse(r.content[0].text)).toMatchObject({ name, prefab: `{4444444444444444}${prefab}`, requestedLayer: wanted });
  });

  it.each([
    { dryRun: false }, { dryRun: undefined }, { side: "US" }, { side: "GLOBAL", kind: "spawn" },
    { type: "coaSpawn", kind: "other" }, { type: "coaTaskAnchor", side: undefined, markerText: undefined, briefingText: undefined },
    { markerText: "two\nlines" }, { position: "1 Infinity 2" }, { layer: "../MARKERS" }, { arbitrary: true },
  ])("refuses bad input before pinning: %o", async override => {
    expect((await call({ ...req, ...override })).isError).toBe(true);
    expect(acquire).not.toHaveBeenCalled();
  });

  it("refuses when disabled or when capability is stale", async () => {
    config.coalitionTools = false;
    expect((await call(req)).isError).toBe(true);
    expect(acquire).not.toHaveBeenCalled();
    config.coalitionTools = true;
    cap = { status: "ok", capability: "legacy" };
    expect((await call(req)).isError).toBe(true);
    expect(read.mock.calls).toEqual([["EMCP_WB_CoaPlace", { action: "capabilities" }]]);
  });

  it.each([
    { count: -1 }, { count: 2.5 }, { count: 250001 }, { visited: 1 }, { nullIndex: true },
    { index: 1 }, { lobby: [] }, { lobby: [{ ...fixed.lobby[0], position: "11 20 30" }] },
    { folders: [layer("_INIT"), { ...layer("MARKERS"), locked: true }] },
    { folders: [layer("_INIT"), layer("One/MARKERS"), layer("Two/MARKERS")] },
    { folders: [layer("_INIT"), { ...layer("MARKERS"), layer: false }] },
  ])("refuses unproved scene evidence: %o", async override => {
    scenes = [{ ...fixed, ...override }];
    expect((await call(req)).isError).toBe(true);
  });

  it.each([{ current: -1 }, { numScenes: 0 }, { numScenes: 2 }, { current: 1 }, { complete: false }, { absPath: "elsewhere" }, { scenes: null }])(
    "refuses a mismatched inventory envelope: %o", async override => {
      context = override;
      expect((await call(req)).isError).toBe(true);
    },
  );

  it("refuses a duplicate scene index or a second scene with the mission layer", async () => {
    for (const index of [0, 1]) {
      scenes = [fixed, { ...fixed, index, lobby: [], folders: [layer("MARKERS")] }];
      expect((await call(req)).isError).toBe(true);
    }
  });

  it("uses a bound camera read only when position is omitted, and refuses its absence", async () => {
    const input = { ...req, position: undefined };
    const r = await call(input);
    expect(JSON.parse(r.content[0].text).position).toBe("8 9 10");
    expect(read.mock.calls.filter(([api]) => api === "EMCP_WB_GetCameraPos")).toHaveLength(1);
    camera = { status: "ok", position: "" };
    expect((await call(input)).isError).toBe(true);
  });

  it("rejects missing, non-absolute, and unsafe original world paths before inventory", async () => {
    for (const absPath of [undefined, "Check.ent", `${project}/Worlds/../Worlds/Check.ent`, `${project}/Worlds/Missing.ent`]) {
      read.mockClear();
      info.absPath = absPath;
      expect((await call(req)).isError).toBe(true);
      expect(read.mock.calls).toHaveLength(2);
    }
  });

  it("refuses a linked original directory before real-path normalization", async () => {
    const linked = join(project, "Linked");
    symlinkSync(dirname(world), linked, process.platform === "win32" ? "junction" : "dir");
    info.absPath = join(linked, "Check.ent");
    expect((await call(req)).content[0].text).toMatch(/linked path/);
  });

  it.each(["malformed manifest", "protected manifest", "missing meta", "missing layer", "different resource", "external addon"])(
    "refuses %s before inventory", async which => {
      if (which === "malformed manifest") put(config.launchedGproj!, 'GameProject {\n GUID "not-a-guid"\n}\n');
      if (which === "protected manifest") put(config.launchedGproj!, 'GameProject {\n ID "Renamed"\n GUID "5EB3564A02CE294F"\n}\n');
      if (which === "missing meta") rmSync(`${world}.meta`);
      if (which === "missing layer") rmSync(join(project, "Worlds/Check_Layers/MARKERS.layer"));
      if (which === "different resource") info.worldPath = "$Preview:Elsewhere/Check.ent";
      if (which === "external addon") config.projectPath = join(root, "Other");
      expect((await call(req)).isError).toBe(true);
      expect(read.mock.calls).toHaveLength(2);
    },
  );

  it.each(["missing", "ambiguous", "unreadable header", "duplicate GUID"])("refuses a %s prefab", async kind => {
    const p = join(root, "CRF", marker);
    if (kind === "missing") rmSync(p);
    if (kind === "ambiguous") put(join(root, "CRF", "Other", marker), "GenericEntity {\n}\n");
    if (kind === "unreadable header") put(p, "");
    if (kind === "duplicate GUID") {
      put(join(root, "CRF", "Other.et"), "GenericEntity {\n}\n");
      put(join(root, "CRF", "Other.et.meta"), `MetaFileClass {\n Name "{${prefabGuid}}Other.et"\n}\n`);
    }
    expect((await call(req)).isError).toBe(true);
  });
});
