import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse as pathParts, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { Config } from "../config.js";
import { parse, parseAll, type EnfusionNode } from "../formats/enfusion-text.js";
import { metaGuid } from "../pak/stack.js";
import { CRF_GUID, LOBBY_GUID, resolveCoalitionRoots } from "../utils/coalition-paths.js";
import { isProtectedAddon } from "../utils/game-paths.js";
import { attributesOf } from "../utils/held-files.js";
import { forbiddenRoot, isContained, realPathOf, validateFilename } from "../utils/safe-path.js";
import type { WorkbenchClient } from "../workbench/client.js";
import { flag } from "../workbench/protocol.js";
import { GUIDE_LAYERS } from "./mission-checks.js";
import { prop } from "./mission-model.js";
import { classifyPath } from "./mission-prefabs.js";

export const previewTypes = ["coaMarker", "coaSpawn", "coaTaskAnchor"] as const;
export const previewFields = {
  dryRun: z.boolean().optional(),
  side: z.string().optional(),
  kind: z.string().optional(),
  layer: z.string().optional(),
  entityName: z.string().optional(),
  markerText: z.string().optional(),
  briefingText: z.string().optional(),
  crfPath: z.string().optional(),
  lobbyPath: z.string().optional(),
  source: z.enum(["clone", "workshop"]).optional(),
};
const inputs = z.object({ ...previewFields, type: z.enum(previewTypes), position: z.string().optional() }).strict();
const id = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const guid = /^[0-9A-F]{16}$/;
const validGuid = (g: string | undefined) => g !== undefined && g !== "0000000000000000" && guid.test(g);
const control = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/;
const tail = (p: string) => p.split(/[\\/]/).at(-1);
const vec = (value: unknown) => {
  if (typeof value !== "string" || control.test(value)) return;
  const parts = value.trim().split(/ +/);
  if (parts.length === 3 && parts.every(v => /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(v) && Number.isFinite(Number(v)))) {
    return parts.map(Number);
  }
};
function fail(why: string): never {
  throw new Error(why);
}

function proposal(input: z.infer<typeof inputs>) {
  const { type, kind = type === "coaMarker" ? "objective" : "spawn", markerText, briefingText, entityName, position } = input;
  if (input.dryRun !== true) fail("Coalition previews require dryRun: true.");
  if (position !== undefined && !vec(position)) fail("Position must be three finite coordinates.");
  if ([markerText, briefingText, entityName].some(v => v !== undefined && control.test(v))) fail("Names and text must be single-line.");
  if (entityName !== undefined && !entityName.trim()) fail("Entity name must not be blank.");
  if (input.source === "workshop" && (input.crfPath !== undefined || input.lobbyPath !== undefined)) fail("Workshop source does not accept clone paths.");

  const side = input.side === "CIV" ? "CIVILIAN" : input.side;
  const ordinarySide = side !== undefined && ["BLUFOR", "OPFOR", "INDFOR", "CIVILIAN"].includes(side);
  let choice: { suffix: string; family: string; copy: "crf" | "lobby"; layer: string };
  if (type === "coaTaskAnchor" && input.side === undefined && input.kind === undefined && entityName) {
    choice = { suffix: "Systems/TaskCreator/CRF_task_empty.et", family: "taskAnchor", copy: "crf", layer: "OBJECTIVES" };
  } else if (type === "coaMarker" && kind === "objective" && (ordinarySide || side === "GLOBAL")) {
    choice = { suffix: `Markers/ObjectiveMarkers/NEW/${side}_NewObjectiveMarker.et`, family: "objectiveMarker", copy: "crf", layer: "MARKERS" };
  } else if (type === "coaMarker" && kind === "spawn" && ordinarySide) {
    choice = { suffix: `Markers/SpawnMarkers/${side}_SpawnMarker.et`, family: "spawnMarker", copy: "lobby", layer: "MARKERS" };
  } else if (type === "coaSpawn" && ordinarySide) {
    const paths = {
      spawn: `SpawnPoints/SpawnPoints/${side}_Spawn.et`,
      groupSpawn: `SpawnPoints/SpawnPoints/Groups/${side}_InitalGroupSpawn.et`,
      msp: `SpawnPoints/SpawnPoints/Vehicles/${side === "CIVILIAN" ? "CIV" : side}_MSP.et`,
      vehicleSpawner: `SpawnPoints/VehicleSpawner/${side}_VehicleSpawner.et`,
    };
    if (!Object.hasOwn(paths, kind)) return fail("Unsupported Coalition spawn kind.");
    choice = { suffix: paths[kind as keyof typeof paths], family: kind, copy: "lobby", layer: kind === "groupSpawn" ? "SPAWNPOINTSGROUPS" : "SPAWNPOINTS" };
  } else {
    return fail(type === "coaTaskAnchor" ? "A task anchor requires an explicit entityName and no side or kind." : "Unsupported Coalition type, side or kind.");
  }
  if (choice.family !== "objectiveMarker" && (markerText !== undefined || briefingText !== undefined)) fail("Text is supported only for objective markers in this preview.");
  const layer = input.layer ?? choice.layer;
  if (!id.test(layer)) fail("Invalid Coalition layer name.");
  return { ...choice, layer, side, kind, props: { m_sDescription: markerText, m_sMissionMarkerDescription: briefingText } };
}

async function checkedPath(original: string, directory = false): Promise<string> {
  if (!absoluteWorld(original)) return fail("Expected an absolute local path.");
  const { root } = pathParts(original);
  const segments = original.slice(root.length).split(/[\\/]/);
  for (const part of segments) {
    validateFilename(part);
    if (control.test(part)) fail("Unsafe original path segment.");
  }
  let next = root;
  for (const [i, part] of segments.entries()) {
    next = join(next, part);
    const st = lstatSync(next);
    const attrs = await attributesOf(next);
    if (st.isSymbolicLink() || attrs === undefined || (attrs & 0x400)) fail(`Unreadable or linked path: ${next}`);
    if (i === segments.length - 1) {
      if (directory ? !st.isDirectory() : !st.isFile() || st.nlink !== 1) fail(`Not a unique regular ${directory ? "directory" : "file"}: ${next}`);
    } else if (!st.isDirectory()) fail(`Not a directory: ${next}`);
  }
  return realPathOf(original);
}

async function missionEvidence(config: Config, live: LiveWorld, layer: string) {
  const world = await checkedPath(live.absPath);
  if (tail(live.worldPath)?.toLowerCase() !== tail(live.absPath)?.toLowerCase() ||
      (absoluteWorld(live.worldPath) && await checkedPath(live.worldPath) !== world)) fail("Workbench reported conflicting world paths.");
  const manifest = config.launchedGproj;
  if (!manifest || basename(manifest).toLowerCase() !== "addon.gproj" || forbiddenRoot(config, world) ||
      (process.platform === "win32" && /^c:\\(?:arma reforger\\addons|arma reforger modding\\workbench\\addons)(?:\\|$)/i.test(world))) {
    return fail("The world is not in an allowed explicit launch addon.");
  }
  const owner = await checkedPath(manifest);
  const root = dirname(owner);
  if (!isContained(root, world) || !isContained(realPathOf(config.projectPath), root) || forbiddenRoot(config, owner)) fail("The world is outside the allowed launch addon.");
  for (let dir = dirname(world); dir !== root; dir = dirname(dir)) {
    if (readdirSync(dir).some(f => /\.gproj$/i.test(f))) fail("A nearer addon manifest owns the world.");
  }
  if (readdirSync(root).filter(f => /\.gproj$/i.test(f)).length !== 1) fail("The owning addon manifest is ambiguous.");
  const project = parse(readFileSync(owner, "utf8"));
  const ownerId = prop(project, "ID");
  const ownerGuid = prop(project, "GUID")?.toUpperCase();
  if (project.type !== "GameProject" || !ownerId || !/^[A-Za-z0-9_ -]+$/.test(ownerId) || !validGuid(ownerGuid) ||
      ["ID", "GUID"].some(key => project.properties.filter(p => p.key === key).length !== 1)) fail("Malformed addon ID or GUID.");
  if (isProtectedAddon(config, owner) || ownerGuid === CRF_GUID || ownerGuid === LOBBY_GUID ||
      [ownerId, basename(root)].some(s => /^(?:CRF|COALITION[-_ ]?(?:Reforger[-_ ]?Framework|Lobby))$/i.test(s ?? ""))) fail("Protected addon.");

  const meta = await checkedPath(`${live.absPath}.meta`);
  const resource = parse(readFileSync(meta, "utf8"));
  const registered = /^\{([0-9A-Fa-f]{16})\}(.+\.ent)$/i.exec(prop(resource, "Name") ?? "");
  const resourceParts = registered?.[2].split(/[\\/]/) ?? [];
  for (const part of resourceParts) validateFilename(part);
  if (!registered || resource.properties.filter(p => p.key === "Name").length !== 1 || !validGuid(registered[1].toUpperCase()) ||
      !isContained(root, meta) || await checkedPath(join(dirname(manifest), ...resourceParts)) !== world) {
    fail("The world meta does not identify the open world.");
  }
  if (!absoluteWorld(live.worldPath)) {
    const prefix = /^\{([0-9A-Fa-f]{16})\}|^\$[^:\\/]+:/.exec(live.worldPath);
    const resourcePath = live.worldPath.slice(prefix?.[0].length ?? 0).replaceAll("\\", "/");
    const actual = relative(root, world).replaceAll("\\", "/");
    const norm = (p: string) => process.platform === "win32" ? p.toLowerCase() : p;
    if (norm(resourcePath) !== norm(actual) || (prefix?.[1] && prefix[1].toUpperCase() !== registered[1].toUpperCase())) {
      fail("The reported resource does not name the open world.");
    }
  }
  const nodes = parseAll(readFileSync(world, "utf8"));
  if (!nodes.length) fail("The saved world is empty.");
  const layersPath = live.absPath.slice(0, -4) + "_Layers";
  const layerDir = await checkedPath(layersPath, true);
  if (!isContained(root, layerDir)) fail("The reader layer directory is outside the addon.");
  const layerFiles = readdirSync(layerDir).filter(f => /\.layer$/i.test(f));
  const names = layerFiles.map(f => f.slice(0, -6));
  if (new Set(names.map(n => n.toLowerCase())).size !== names.length || !names.includes(layer)) fail("Missing or ambiguous reader layer file.");
  const required = GUIDE_LAYERS.filter(n => names.includes(n));
  const lobbyNodes: EnfusionNode[] = [];
  const findLobby = (ns: EnfusionNode[], rootLevel: boolean) => {
    for (const n of ns) {
      if (n.inheritance && /\/COA_Lobby\.et$/i.test(n.inheritance)) {
        if (!rootLevel || n.group) fail("The saved Lobby is nested or grouped.");
        lobbyNodes.push(n);
      }
      findLobby(n.children, false);
    }
  };
  findLobby(nodes, true);
  let readerLayerFile = "";
  for (const file of layerFiles) {
    const path = await checkedPath(join(layersPath, file));
    if (!isContained(layerDir, path)) fail("Reader layer file is outside the layer directory.");
    findLobby(parseAll(readFileSync(path, "utf8")), true);
    if (file === `${layer}.layer`) readerLayerFile = path;
  }
  const [saved] = lobbyNodes;
  const lobbyGuid = /^\{([0-9A-Fa-f]{16})\}/.exec(saved?.inheritance ?? "")?.[1]?.toUpperCase();
  const coords = vec(prop(saved, "coords"));
  if (lobbyNodes.length !== 1 || !validGuid(lobbyGuid) || !coords || !required.length || !readerLayerFile) return fail("The saved mission does not prove a unique Lobby, position and reader layer.");
  return { lobbyGuid: lobbyGuid!, coords, name: saved.id ?? "", required, readerLayerFile, addonManifest: owner };
}

function prefabEvidence(config: Config, input: z.infer<typeof inputs>, rule: ReturnType<typeof proposal>) {
  const copy = resolveCoalitionRoots(config, input.crfPath, input.lobbyPath, input.source)[rule.copy];
  if (copy.kind !== "loose" && readdirSync(dirname(copy.root))
    .filter(n => n.toUpperCase().endsWith(`_${rule.copy === "crf" ? CRF_GUID : LOBBY_GUID}`)).length !== 1) fail("Ambiguous Workshop copy.");
  const paths = copy.list("").filter(p => !/\.meta$/i.test(p));
  const matches = paths.filter(p => p === rule.suffix || p.endsWith(`/${rule.suffix}`));
  const [path] = matches;
  if (matches.length !== 1 || !path) return fail("The exact Coalition prefab is missing or ambiguous.");
  const hit = classifyPath(path);
  if (hit?.kind !== rule.family || hit.side !== (rule.side === "CIVILIAN" ? "CIV" : rule.side)) fail("The selected prefab does not match the Coalition classifier.");
  const guidAt = (p: string) => (copy.kind === "loose" ? metaGuid(copy.root, p) : copy.guidOf(p))?.toUpperCase();
  const g = guidAt(path);
  if (!validGuid(g) || paths.some(p => p !== path && guidAt(p) === g)) fail("The selected prefab GUID is missing or ambiguous.");
  const bytes = copy.read(path);
  if (!bytes?.length) return fail("The selected prefab could not be read.");
  const className = parse(bytes.toString("utf8")).type;
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(className)) fail("The selected prefab header class could not be read.");
  return { prefab: `{${g}}${path}`, source: copy.label, sourceForced: input.source ?? null, className };
}

const count = z.number().int().nonnegative().max(250_000);
const wireFlag = z.preprocess(flag, z.boolean());
const wireFalse = z.preprocess(flag, z.literal(false));
const wireTrue = z.preprocess(flag, z.literal(true));
const scene = z.object({
  index: count, count, visited: count, nullIndex: wireFalse,
  folders: z.array(z.object({ path: z.string().min(1), layer: wireFlag, locked: wireFlag })).max(4096),
  lobby: z.array(z.object({ guid: z.string().regex(guid), name: z.string(), position: z.string() })).max(250_000),
  names: z.array(z.string()).max(250_000),
});
const inventory = z.object({
  status: z.literal("ok"), complete: wireTrue, instanceToken: z.string().min(1),
  gameMode: wireFalse, prefabEditMode: wireFalse,
  worldPath: z.string(), absPath: z.string(),
  numScenes: count.min(1).max(64), current: count, scenes: z.array(scene).max(64),
});

function sceneEvidence(raw: unknown, live: LiveWorld, saved: Awaited<ReturnType<typeof missionEvidence>>, layer: string, names: boolean) {
  const data = inventory.parse(raw);
  const { current, numScenes, scenes } = data;
  if (data.worldPath !== live.worldPath || data.absPath !== live.absPath ||
      current >= numScenes || scenes.length !== numScenes ||
      scenes.reduce((total, s) => total + s.count, 0) > 250_000 ||
      new Set(scenes.map(s => s.index)).size !== numScenes) return fail("Incomplete inventory or conflicting editor world.");
  const expected = [...new Set([...saved.required, layer])];
  const hits = (s: z.infer<typeof scene>, name: string) => s.folders.filter(f => tail(f.path)?.toLowerCase() === name.toLowerCase());
  let targetLayer = "";
  for (const s of scenes) {
    if (s.index >= numScenes || s.visited !== s.count || s.lobby.length > s.count || s.names.length !== (names ? s.count : 0) ||
        new Set(s.folders.map(f => f.path.toLowerCase())).size !== s.folders.length) fail("Scene slots or folders are incomplete or ambiguous.");
    if (s.index !== current) {
      if (s.lobby.length || expected.some(n => hits(s, n).length)) fail("Another scene has the Lobby or a mission layer.");
      continue;
    }
    const [lobby] = s.lobby;
    const pos = vec(lobby?.position);
    if (s.lobby.length !== 1 || !pos || lobby?.guid !== saved.lobbyGuid || lobby.name !== saved.name ||
        Math.hypot(...pos.map((n, i) => n - saved.coords[i])) > 0.01) fail("The current scene does not match the saved Lobby identity.");
    for (const name of expected) {
      const candidates = hits(s, name);
      const [f] = candidates;
      if (candidates.length !== 1 || f?.layer !== true || tail(f.path) !== name || (name === layer && f.locked !== false)) fail(`Missing, locked or conflicting scene layer: ${name}`);
      if (name === layer) targetLayer = f.path;
    }
  }
  return { data, targetLayer };
}

export async function coalitionPreview(client: WorkbenchClient, config: Config | undefined, raw: unknown) {
  try {
    if (!config?.coalitionTools) return fail("Coalition previews are disabled.");
    const input = inputs.parse(raw);
    const rule = proposal(input);
    return await renderCoalitionPreview(client, async (live, read) => {
      const saved = await missionEvidence(config, live, rule.layer);
      const context = async (names: boolean) => sceneEvidence(
        await read("EMCP_WB_CoaPlace", { action: "context", layer: rule.layer, lobbyGuid: saved.lobbyGuid, names }),
        live, saved, rule.layer, names,
      );
      const first = await context(false);
      let position = input.position;
      if (position === undefined) {
        const camera = object(await read("EMCP_WB_GetCameraPos", {}));
        if (camera?.status !== "ok" || typeof camera.position !== "string" || !vec(camera.position)) return fail("Camera position could not be read. Pass position explicitly.");
        position = camera.position;
      }
      const prefab = prefabEvidence(config, input, rule);
      const final = await context(true);
      if (!isDeepStrictEqual(first.data, { ...final.data, scenes: final.data.scenes.map(s => ({ ...s, names: [] })) })) fail("The scene inventory changed during the preview.");
      const occupied = new Set(final.data.scenes.flatMap(s => s.names));
      let name = input.entityName;
      if (name === undefined) {
        for (let n = 1; n <= 999; n++) {
          const candidate = `${rule.side}_${rule.kind}_${n}`;
          if (!occupied.has(candidate)) {
            name = candidate;
            break;
          }
        }
      }
      if (!name || occupied.has(name)) fail("No free entity name was confirmed.");
      return { ...prefab, name, position, props: rule.props, requestedLayer: rule.layer, resolvedLayer: final.targetLayer,
        selectedScene: final.data.current, numScenes: final.data.numScenes, current: final.data.current,
        scenes: first.data.scenes.map(({ names: _names, ...s }) => s), saved,
        readerLayerNote: "Candidate by the saved mission reader convention only, not a verified save destination." };
    });
  } catch (error) {
    return { isError: true, content: [{ type: "text" as const, text: `Coalition preview refused: ${error instanceof Error ? error.message : String(error)} Nothing was placed.` }] };
  }
}

type LiveWorld = Readonly<{ worldPath: string; absPath: string }>;
type Reader = Awaited<ReturnType<WorkbenchClient["coalitionPreviewReader"]>>;

const object = (value: unknown) => value && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : undefined;
const worldPathString = (value: unknown): value is string =>
  typeof value === "string" && !/[\u0000-\u001f\u007f]/.test(value) && /\.ent$/i.test(value);
const absoluteWorld = (value: string) => process.platform === "win32" ? /^[A-Za-z]:[\\/]/.test(value) : isAbsolute(value);

export async function renderCoalitionPreview(
  client: Pick<WorkbenchClient, "coalitionPreviewReader">,
  completePreview: (world: LiveWorld, read: Reader["read"]) => Promise<Record<string, unknown>>,
) {
  const { check, read } = await client.coalitionPreviewReader();
  const cap = object(await read("EMCP_WB_CoaPlace", { action: "capabilities" }));
  if (cap?.status !== "ok" || cap.capability !== "coa-place-1") {
    throw new Error("The required Coalition preview handler did not confirm its capability.");
  }
  const info = object(await read("EMCP_WB_EditorControl", { action: "worldInfo" }));
  if (info?.status !== "ok" || flag(info.gameMode) !== false || flag(info.prefabEditMode) !== false ||
      !worldPathString(info.worldPath) || !worldPathString(info.absPath) || !absoluteWorld(info.absPath)) {
    throw new Error("Workbench did not report an open world and its absolute path in Edit mode.");
  }
  const world = Object.freeze({ worldPath: info.worldPath, absPath: info.absPath });
  const preview = await completePreview(world, read);
  check();
  return {
    content: [{
      type: "text" as const,
      text: JSON.stringify({ ...preview, ...world, message: "Preview only. Nothing was placed." }),
    }],
  };
}
