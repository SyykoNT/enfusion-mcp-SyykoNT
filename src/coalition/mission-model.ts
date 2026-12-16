import { join } from "node:path";
import type { Config } from "../config.js";
import { parseAll, type EnfusionNode } from "../formats/enfusion-text.js";
import type { Layer } from "../pak/stack.js";
import { parseParentPath, readEtFile, stripGuid } from "../utils/prefab-ancestry.js";

export const SIDES = ["BLUFOR", "OPFOR", "INDFOR", "CIV"] as const;
export type Side = (typeof SIDES)[number];
export const SLOTS_FIELD: Record<Side, string> = { BLUFOR: "m_BLUFORSlots", OPFOR: "m_OPFORSlots", INDFOR: "m_INDFORSlots", CIV: "m_CIVSlots" };
export const SETTINGS_FIELD: Record<Side, string> = {
  BLUFOR: "m_BLUFORGearScriptSettings", OPFOR: "m_OPFORGearScriptSettings", INDFOR: "m_INDFORGearScriptSettings", CIV: "m_CIVILIANGearScriptSettings",
};

export interface MissionEntity {
  layer: string;
  className: string;
  name?: string;
  prefab?: string;
  node: EnfusionNode;
  parent?: MissionEntity;
}

export interface Mission {
  copy: Layer;
  root: string;
  worldRel: string;
  layers: { name: string; entities: number; error?: string }[];
  entities: MissionEntity[];
  lobby?: MissionEntity;
  slots: Partial<Record<Side, EnfusionNode[]>>;
  confs: string[];
}

export const prop = (n: EnfusionNode | undefined, key: string): string | undefined => {
  const v = n?.properties.find((p) => p.key === key)?.value;
  return typeof v === "string" ? v : undefined;
};
export const member = (n: EnfusionNode | undefined, key: string) => n?.children.find((c) => c.type === key);
export const components = (e: MissionEntity) => member(e.node, "components")?.children ?? [];

export const textOf = (copy: Layer, path: string) => copy.read(path)?.toString("utf-8");
export const filesIn = (copy: Layer, dir: string) => copy.list(dir).filter((f) => !f.slice(dir.length + 1).includes("/"));

export interface MissionReader {
  text(copy: Layer, path: string): string;
  game(path: string): string | undefined;
  failure(path: string, reason: string): void;
}

export function chainOf(prefab: string, copies: Layer[], config: Config, reader?: MissionReader): { path: string; text: string }[] {
  const out: { path: string; text: string }[] = [];
  const seen = new Set<string>();
  for (let p: string | null = prefab; p && out.length < 20; ) {
    const path = stripGuid(p);
    if (seen.has(path.toLowerCase())) break;
    seen.add(path.toLowerCase());
    let text: string | undefined;
    if (reader) {
      try {
        const copy = copies.find((c) => c.exists(path));
        text = copy ? reader.text(copy, path) : reader.game(path);
        if (text === undefined) reader.failure(path, "Prefab ancestor is not available.");
        else parseAll(text);
      } catch (e) {
        reader.failure(path, (e as Error).message);
        break;
      }
    } else text = copies.map((c) => textOf(c, path)).find((t) => t !== undefined) ?? readEtFile(path, config) ?? undefined;
    if (!text) break;
    out.push({ path, text });
    p = parseParentPath(text).parentPath;
  }
  return out;
}

export function collect(nodes: EnfusionNode[], layer: string, out: MissionEntity[], parent?: MissionEntity): void {
  const add = (node: EnfusionNode, className: string, prefab?: string) => {
    const e: MissionEntity = { layer, className, name: node.id, prefab, node, parent };
    out.push(e);
    for (const c of node.children) if (c.type === "") collect(c.children, layer, out, e);
  };
  for (const n of nodes) {
    if (n.group) for (const m of n.children) add(m, n.type, n.inheritance);
    else add(n, n.type, n.inheritance);
  }
}

export function loadMission(config: Config, copy: Layer, worldRel: string, copies: Layer[] = [copy], reader?: MissionReader): Mission {
  if (!copy.exists(worldRel)) throw new Error(`World not found: ${join(copy.root, worldRel)}`);
  const layersDir = worldRel.replace(/\.ent$/i, "") + "_Layers";
  if (!reader && !copy.exists(layersDir)) throw new Error(`${worldRel} has no _Layers folder (${join(copy.root, layersDir)}).`);

  const layers: Mission["layers"] = [];
  const entities: MissionEntity[] = [];
  for (const file of (reader ? copy.list(layersDir).filter((f) => /\.layer$/i.test(f)) : filesIn(copy, layersDir).filter((f) => f.endsWith(".layer"))).sort()) {
    const name = file.slice(layersDir.length + 1, -".layer".length);
    const before = entities.length;
    try {
      collect(parseAll((reader ? reader.text(copy, file) : textOf(copy, file)) ?? ""), name, entities);
      layers.push({ name, entities: entities.length - before });
    } catch (e) {
      entities.length = before;
      reader?.failure(file, (e as Error).message);
      layers.push({ name, entities: 0, error: e instanceof Error ? e.message : String(e) });
    }
  }

  const lobby = entities.find((e) => !e.parent && e.prefab && stripGuid(e.prefab).endsWith("COA_Lobby.et"));
  const slots: Mission["slots"] = {};
  if (lobby) {
    let levels: EnfusionNode[] | undefined;
    for (const side of SIDES) {
      let field = member(lobby.node, SLOTS_FIELD[side]);
      if (!field) {
        levels ??= chainOf(lobby.prefab!, copies, config, reader).map((l) => parseAll(l.text)[0]);
        field = levels.map((l) => member(l, SLOTS_FIELD[side])).find(Boolean);
      }
      const groups = field?.children.filter((c) => c.className === "COA_SlottingGroup" || c.type === "COA_SlottingGroup") ?? [];
      if (groups.length) slots[side] = groups;
    }
  }

  return { copy, root: copy.root, worldRel, layers, entities, lobby, slots, confs: findConfs(copy, worldRel, reader) };
}

function findConfs(copy: Layer, worldRel: string, reader?: MissionReader): string[] {
  const parts = worldRel.split("/");
  if (parts.length < 2) return [];
  const dir = `Missions/${parts[parts.length - 2]}`;
  return filesIn(copy, dir)
    .filter((f) => f.endsWith(".conf"))
    .map((f) => `${dir}/${f.slice(dir.length + 1)}`)
    .sort()
    .filter((f) => {
      try {
        const header = parseAll((reader ? reader.text(copy, f) : textOf(copy, f)) ?? "").find((n) => n.type === "SCR_MissionHeader");
        return stripGuid(prop(header, "World") ?? "") === worldRel;
      } catch (e) {
        reader?.failure(f, (e as Error).message);
        return false;
      }
    });
}

export const slotRoles = (groups: EnfusionNode[] = []) => groups.flatMap((g) => member(g, "m_aSlots")?.values ?? []);
