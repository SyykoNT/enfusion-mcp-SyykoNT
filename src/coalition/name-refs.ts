import type { EnfusionNode } from "../formats/enfusion-text.js";
import type { Layer } from "../pak/stack.js";
import { levenshtein } from "../utils/fuzzy.js";
import { components, member, prop, textOf, type MissionEntity } from "./mission-model.js";

export interface NameRef {
  entity: string;
  component: string;
  field: string;
  value: string;
  fromDefault?: boolean;
  found?: boolean;
  suggestions?: string[];
}
export interface NameNote { level: "warning" | "info"; text: string }

export const NAME_FIELD = /^m_s\w*(EntityName|BaseName|FlagName|BoundaryName|SpawnName|TriggerName|ZoneName)$/;
export const NAME_LIST = /^m_a\w*Names$/;
export const NOT_NAMES = new Set(["m_sZoneName"]);

const label = (e: MissionEntity) => e.name ?? `${e.className} in ${e.layer}`;

const ATTR = /\[Attribute\(\s*"([^"]*)"[^\]]*\]\s*(?:(?:protected|private|static)\s+)*string\s+(m_s\w+)\s*;/g;
const CLASS = /^\s*(?:modded\s+)?class\s+(\w+)/gm;

export function nameDefaults(copies: Layer[]): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  for (const copy of copies) {
    for (const path of copy.list("Scripts/Game")) {
      if (!path.endsWith(".c")) continue;
      const text = textOf(copy, path) ?? "";
      if (!text.includes("Name;")) continue;
      const classes = [...text.matchAll(CLASS)];
      for (const m of text.matchAll(ATTR)) {
        if (!m[1] || !NAME_FIELD.test(m[2]) || NOT_NAMES.has(m[2])) continue;
        const cls = classes.filter((c) => c.index! < m.index!).pop()?.[1];
        if (!cls) continue;
        const fields = out.get(cls) ?? new Map<string, string>();
        fields.set(m[2], m[1]);
        out.set(cls, fields);
      }
    }
  }
  return out;
}

export function collectNameRefs(entities: MissionEntity[], defaults = new Map<string, Map<string, string>>()): NameRef[] {
  const refs: NameRef[] = [];
  for (const e of entities) {
    for (const comp of components(e)) {
      for (const [field, value] of defaults.get(comp.type) ?? []) {
        if (prop(comp, field) === undefined) refs.push({ entity: label(e), component: comp.type, field, value, fromDefault: true });
      }
      const walk = (n: EnfusionNode) => {
        for (const p of n.properties) {
          if (typeof p.value === "string" && p.value && NAME_FIELD.test(p.key) && !NOT_NAMES.has(p.key)) {
            refs.push({ entity: label(e), component: comp.type, field: p.key, value: p.value });
          }
        }
        for (const c of n.children) {
          if (NAME_LIST.test(c.type)) for (const v of c.values) if (v) refs.push({ entity: label(e), component: comp.type, field: c.type, value: v });
          walk(c);
        }
      };
      walk(comp);
    }
  }
  return refs;
}

export function gamemodeNames(entities: MissionEntity[], names: Set<string>): { refs: NameRef[]; notes: NameNote[] } {
  const refs: NameRef[] = [];
  const notes: NameNote[] = [];
  const fixed = (e: MissionEntity, comp: string, ...values: string[]) =>
    refs.push(...values.map((value) => ({ entity: label(e), component: comp, field: "(gamemode name)", value })));
  const run = (prefix: string, from: number) => {
    let i = from;
    while (names.has(`${prefix}${i}`)) i++;
    return i - from;
  };

  for (const e of entities) {
    for (const comp of components(e)) {
      switch (comp.type) {
        case "CRF_SearchAndDestroyGamemodeManager":
          fixed(e, comp.type, "aSiteTrigger", "bSiteTrigger");
          break;
        case "CRF_RushGamemodeManager": {
          const zones = Number(prop(comp, "m_iNumberOfZones") ?? 3);
          const perZone = Number(prop(comp, "m_iMCOMsPerZone") ?? 2);
          for (let g = 0; g < zones * perZone; g++) fixed(e, comp.type, g < 6 ? `mcom_${"abcdef"[g]}_trigger` : `mcom_${g + 1}_trigger`);
          const legacy = [1, 2, 3].flatMap((z) => [`z${z}_alpha_trigger`, `z${z}_beta_trigger`]).filter((n) => names.has(n));
          if (legacy.length) notes.push({ level: "info", text: `Rush legacy names present (both schemes run): ${legacy.join(", ")}` });
          break;
        }
        case "CRF_RallyGamemodeComponent": {
          fixed(e, comp.type, "rally_start", "rally_end");
          notes.push({ level: "info", text: `Rally checkpoints rally_cp1.. found: ${run("rally_cp", 1)} (counting stops at the first gap)` });
          break;
        }
        case "CRF_GunGame": {
          const n = run("spawnpoint", 0);
          notes.push(
            n
              ? { level: "info", text: `Gun Game spawn points spawnpoint0..spawnpoint${n - 1} found: ${n}` }
              : { level: "warning", text: "Gun Game: no entity named spawnpoint0, so no spawn point is found (CRF_GunGame.c:263-268)" }
          );
          break;
        }
      }
    }
  }
  return { refs, notes };
}

export function resolveNames(refs: NameRef[], names: Set<string>): NameRef[] {
  const all = [...names];
  return refs.map((r) => {
    if (names.has(r.value)) return { ...r, found: true };
    const v = r.value.toLowerCase();
    const suggestions = all
      .map((n) => ({ n, d: levenshtein(v, n.toLowerCase()) }))
      .filter((x) => x.d <= 2)
      .sort((a, b) => a.d - b.d || a.n.localeCompare(b.n))
      .slice(0, 3)
      .map((x) => x.n);
    return { ...r, found: false, suggestions };
  });
}

export function taskEntries(entities: MissionEntity[]) {
  return entities.flatMap((e) =>
    components(e)
      .filter((c) => c.type === "CRF_TaskCreatorComponent")
      .flatMap((c) => member(c, "m_aTaskEntries")?.children ?? [])
      .map((t) => ({
        label: prop(t, "m_sTaskLabel"),
        type: prop(t, "m_eTaskType"),
        side: prop(t, "m_eAssignedSide"),
        anchor: prop(t, "m_sSpawnEntityName") ?? "",
      }))
  );
}
