import { collect, prop, type MissionEntity } from "../coalition/mission-model.js";
import type { EnfusionNode } from "../formats/enfusion-text.js";

const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
function layerOrder(a: string, b: string) {
  if (a === b) return 0;
  for (let i = 0; i < a.length && i < b.length;) {
    const x = a.codePointAt(i)!, y = b.codePointAt(i)!;
    if (x !== y) return x - y;
    i += x > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}
const group = <T>(items: Iterable<T>, key: (item: T) => string | undefined) => {
  const result = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    if (k === undefined) continue;
    const list = result.get(k);
    if (list) list.push(item);
    else result.set(k, [item]);
  }
  return result;
};

type Vec = [number, number, number];
interface Member {
  key: string;
  text: string;
  head?: string;
  body?: Member[];
}
interface Entity extends Omit<MissionEntity, "parent"> {
  id?: string;
  coords?: Vec;
  angles?: Vec;
  members: Member[];
  children: Entity[];
  canonical: string;
}
export interface WorldData {
  entities: Entity[];
  headers: Map<string, EnfusionNode[]>;
  layers: Set<string>;
}
export type Change = { path: string; before?: string; after?: string };
type Detail = { before?: string | Vec; after?: string | Vec; distance?: number; parentRelative?: boolean };
const kinds = ["added", "removed", "moved", "renamed", "rotated", "class", "prefab", "layer", "coordsAdded", "coordsRemoved", "anglesAdded", "anglesRemoved", "changed"] as const;
type Kind = typeof kinds[number];
const counts = () => Object.fromEntries(kinds.map(k => [k, 0])) as Record<Kind, number>;
type Entry = {
  entity: string;
  parents: string[];
  nested?: boolean;
  descendants?: number;
  details?: Partial<Record<Kind, Detail>>;
  properties?: Change[];
  omittedProperties?: number;
};
const listNames = ["added", "removed", "moved", "renamed", "changed"] as const;
type List = typeof listNames[number];
type Layer = { name: string; before: number; after: number; counts: ReturnType<typeof counts> } & Record<List, Entry[]>;
export type FileStatus = { path: string; side: string; status: "read" | "unreadable" | "file added" | "file deleted" | "world added" | "world deleted"; reason?: string };
export interface ReportMeta {
  mode: string;
  repo?: string;
  from?: string;
  to?: string;
  base?: string;
  files: FileStatus[];
  warnings: string[];
}

const head = (n: EnfusionNode) => JSON.stringify([n.type, n.className, n.id, n.inheritance, !!n.append]);
const scalar = (v: string, quoted?: boolean) => quoted ? JSON.stringify(v) : v;
function members(n: EnfusionNode, omit: string[] = []): Member[] {
  const all = [
    ...n.properties.filter(p => !omit.includes(p.key)).map(p => ({
      key: p.key,
      text: typeof p.value === "string" ? scalar(p.value, p.quoted) : block(p.value).text,
      pos: p.pos ?? 0,
    })),
    ...n.children.filter(c => !omit.includes(c.type)).map(c => ({ ...block(c, n.type === "components"), pos: c.pos ?? 0 })),
  ];
  return all.sort(new Set(all.map(m => m.key)).size === all.length
    ? (a, b) => order(a.key, b.key)
    : (a, b) => a.pos - b.pos);
}

function block(n: EnfusionNode, component = false): Member {
  const key = n.type + (component ? n.id ?? "" : "");
  const h = head(n);
  const list = !component && !n.className && n.type !== "components";
  const body = list ? undefined : members(n);
  const contents = body?.map(m => [m.key, m.text]) ?? [
    n.values.map((v, i) => scalar(v, n.valuesQuoted?.[i])),
    n.children.map(c => [head(c), members(c).map(m => [m.key, m.text])]),
  ];
  return { key, head: h, body, text: JSON.stringify([h, contents]) };
}

const vec = (n: EnfusionNode, key: string): Vec | undefined => {
  const p = n.properties.find(p => p.key === key);
  const values = typeof p?.value === "string" && !p.quoted ? p.value.split(/\s+/).map(Number) : [];
  return values.length === 3 && values.every(Number.isFinite) ? values as Vec : undefined;
};

export const emptyWorld = (): WorldData => ({ entities: [], headers: new Map(), layers: new Set() });
export function addFile(world: WorldData, path: string, nodes: EnfusionNode[], layer?: string): void {
  const header = layer === undefined ? nodes : layer === "(world file)" ? nodes.filter(n => n.type === "SubScene" || n.type === "Layer") : [];
  if (layer === undefined || header.length) world.headers.set(path, header);
  if (layer === undefined) return;
  world.layers.add(layer);
  const flat: MissionEntity[] = [];
  collect(nodes.filter(n => !header.includes(n)), layer, flat);
  const entities = new Map<MissionEntity, Entity>();
  for (const src of flat) {
    const e: Entity = { ...src, id: prop(src.node, "ID"), coords: vec(src.node, "coords"), angles: vec(src.node, "angles"), members: members(src.node, [""]), children: [], canonical: "" };
    entities.set(src, e);
    (src.parent ? entities.get(src.parent)!.children : world.entities).push(e);
  }
  for (const e of [...entities.values()].reverse()) {
    e.children.sort(sorted);
    e.canonical = JSON.stringify([e.className, e.name, e.prefab, e.members.map(m => [m.key, m.text])])
      + "[" + e.children.map(c => c.canonical).join(",") + "]";
    e.members = e.members.filter(m => !(e.coords && m.key === "coords") && !(e.angles && m.key === "angles"));
  }
}

function propertyChanges(a: Member[], b: Member[], prefix = ""): Change[] {
  const left = group(a, m => m.key), right = group(b, m => m.key);
  const changes: Change[] = [];
  for (const k of [...new Set([...left.keys(), ...right.keys()])].sort(order)) {
    const x = left.get(k) ?? [], y = right.get(k) ?? [];
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      const old = x[i], next = y[i];
      if (old?.text === next?.text) continue;
      const path = `${prefix}${k}${Math.max(x.length, y.length) > 1 ? `[${i}]` : ""}`;
      if (old?.body && next?.body && old.head === next.head) changes.push(...propertyChanges(old.body, next.body, path + "."));
      else changes.push({ path, before: old?.text, after: next?.text });
    }
  }
  const keys = (ms: Member[]) => JSON.stringify(ms.map(m => m.key));
  if (a.length === b.length && left.size === right.size && [...left].every(([k, v]) => right.get(k)?.length === v.length) && keys(a) !== keys(b)) {
    changes.push({ path: prefix + "(member order)", before: keys(a), after: keys(b) });
  }
  return changes;
}

function headers(a: WorldData, b: WorldData): Change[] {
  const result: Change[] = [];
  const key = (n: EnfusionNode) => n.type + (n.type === "Layer" ? ` ${n.id ?? ""}` : "");
  for (const file of [...new Set([...a.headers.keys(), ...b.headers.keys()])].sort(order)) {
    const left = group(a.headers.get(file) ?? [], key), right = group(b.headers.get(file) ?? [], key);
    for (const k of [...new Set([...left.keys(), ...right.keys()])].sort(order)) {
      const x = left.get(k) ?? [], y = right.get(k) ?? [];
      for (let i = 0; i < Math.max(x.length, y.length); i++) {
        const path = `${file}.${k}${Math.max(x.length, y.length) > 1 ? `[${i}]` : ""}`;
        const old = x[i], next = y[i];
        if (!old || !next) result.push({ path, before: old && JSON.stringify([head(old), members(old).map(m => [m.key, m.text])]), after: next && JSON.stringify([head(next), members(next).map(m => [m.key, m.text])]) });
        else {
          if (head(old) !== head(next)) result.push({ path: path + ".(head)", before: head(old), after: head(next) });
          result.push(...propertyChanges(members(old), members(next), path + "."));
        }
      }
    }
  }
  return result;
}

const sorted = (a: Entity, b: Entity) => order(a.canonical, b.canonical) || layerOrder(a.layer, b.layer);
const label = (e: Entity) => `${e.className}${e.name ? ` ${e.name}` : ""}${e.prefab ? ` : ${e.prefab}` : ""}${e.coords ? ` @ ${e.coords.join(" ")}` : ""}${e.id ? ` (ID ${e.id})` : ""}`;
const bucket = (e: Entity) => e.prefab === undefined ? `class:${e.className}` : `prefab:${e.prefab}`;
const keyID = (e: Entity) => e.id;
const keyName = (e: Entity) => e.name || undefined;
const walk = (roots: Entity[], visit: (e: Entity, parents: string[]) => void, parents: string[] = []) => {
  for (const e of roots) {
    visit(e, parents);
    if (e.children.length) walk(e.children, visit, [...parents, label(e)]);
  }
};

export function compareWorlds(a: WorldData, b: WorldData, meta: ReportMeta, radius: number, threshold: number) {
  const byLayer = new Map<string, Layer>();
  for (const name of [...new Set([...a.layers, ...b.layers])].sort(layerOrder)) {
    byLayer.set(name, { name, before: 0, after: 0, counts: counts(), added: [], removed: [], moved: [], renamed: [], changed: [] });
  }
  walk(a.entities, e => byLayer.get(e.layer)!.before++);
  walk(b.entities, e => byLayer.get(e.layer)!.after++);
  const warnings = [...meta.warnings];
  const size = Math.max(radius, 1);
  const cell = (v: Vec) => v.map(x => Math.floor(x / size)) as Vec;
  const offsets = [-1, 0, 1];
  function scope(old: Entity[], fresh: Entity[], parents: string[]) {
    const left = new Set(old), right = new Set(fresh);
    const pair = (x: Entity, y: Entity) => {
      left.delete(x);
      right.delete(y);
      const layer = byLayer.get(y.layer)!;
      const details: NonNullable<Entry["details"]> = {};
      for (const k of ["renamed", "class", "prefab", "layer"] as const) {
        const prop = k === "renamed" ? "name" : k === "class" ? "className" : k;
        if (x[prop] !== y[prop]) details[k] = { before: x[prop], after: y[prop] };
      }
      if (x.coords && y.coords) {
        const distance = Math.hypot(x.coords[0] - y.coords[0], x.coords[1] - y.coords[1], x.coords[2] - y.coords[2]);
        if (distance > threshold) details.moved = { before: x.coords, after: y.coords, distance, parentRelative: !!parents.length };
      } else if (x.coords || y.coords) details[x.coords ? "coordsRemoved" : "coordsAdded"] = { before: x.coords, after: y.coords, parentRelative: !!parents.length };
      if (x.angles && y.angles) {
        if (x.angles.some((v, i) => Math.abs(v - y.angles![i]) > 0.01)) details.rotated = { before: x.angles, after: y.angles };
      } else if (x.angles || y.angles) details[x.angles ? "anglesRemoved" : "anglesAdded"] = { before: x.angles, after: y.angles };
      const props = x.canonical === y.canonical ? [] : propertyChanges(x.members, y.members);
      for (const k of Object.keys(details) as Kind[]) layer.counts[k]++;
      if (props.length) layer.counts.changed++;
      const entry: Entry = { entity: label(y), parents, details, properties: props.slice(0, 10), omittedProperties: Math.max(0, props.length - 10) };
      if (details.moved) layer.moved.push(entry);
      if (details.renamed) layer.renamed.push(entry);
      if (props.length || Object.keys(details).some(k => k !== "moved" && k !== "renamed")) layer.changed.push(entry);
      if (x.children.length || y.children.length) scope(x.children, y.children, [...parents, label(y)]);
    };
    for (const [field, key] of [["ID", keyID], ["name", keyName]] as const) {
      const duplicates = new Set([...group(old, key), ...group(fresh, key)].filter(([, es]) => es.length > 1).map(([k]) => k));
      for (const k of [...duplicates].sort(order)) warnings.push(`Duplicate ${field}: ${k}${parents.length ? ` under ${parents.join(" / ")}` : ""}`);
      const n = group(right, key);
      for (const [k, es] of [...group(left, key)].sort(([x], [y]) => order(x, y))) {
        const next = n.get(k);
        if (es.length === 1 && next?.length === 1) pair(es[0], next[0]);
      }
    }
    for (const key of [(e: Entity) => JSON.stringify([e.canonical, e.layer]), (e: Entity) => e.canonical]) {
      const n = group([...right].sort(sorted), key);
      for (const [k, es] of group([...left].sort(sorted), key)) {
        const next = n.get(k);
        if (next) for (let i = 0; i < Math.min(es.length, next.length); i++) pair(es[i], next[i]);
      }
    }
    const grid = group(right, e => JSON.stringify([bucket(e), e.coords ? cell(e.coords) : null]));
    for (const x of [...left].sort(sorted)) {
      const [i, j, k] = x.coords ? cell(x.coords) : [0, 0, 0];
      const cells = x.coords
        ? new Set(offsets.flatMap(a => offsets.flatMap(b => offsets.map(c => JSON.stringify([bucket(x), [i + a, j + b, k + c]])))))
        : [JSON.stringify([bucket(x), null])];
      let best: Entity | undefined, distance = Infinity;
      for (const key of cells) for (const y of grid.get(key) ?? []) {
        if (!right.has(y)) continue;
        const d = x.coords && y.coords ? Math.hypot(x.coords[0] - y.coords[0], x.coords[1] - y.coords[1], x.coords[2] - y.coords[2]) : 0;
        if (d <= radius && (d < distance || (d === distance && best &&
            (order(y.canonical, best.canonical) || Number(y.layer !== x.layer) - Number(best.layer !== x.layer) || layerOrder(y.layer, best.layer)) < 0))) {
          best = y;
          distance = d;
        }
      }
      if (best) pair(x, best);
    }
    for (const [kind, remaining] of [["removed", left], ["added", right]] as const) {
      for (const root of [...remaining].sort(sorted)) {
        const list = byLayer.get(root.layer)![kind];
        const start = list.length;
        walk([root], (e, p) => {
          byLayer.get(e.layer)!.counts[kind]++;
          list.push({ entity: label(e), parents: [...parents, ...p], nested: p.length > 0 });
        });
        list[start].descendants = list.length - start - 1;
      }
    }
  }
  scope(a.entities, b.entities, []);
  return report(meta, [...byLayer.values()], headers(a, b), warnings, { matchRadius: radius, moveThreshold: threshold });
}

export function summarizeWorld(world: WorldData, meta: ReportMeta) {
  const entities: Entity[] = [];
  let nested = 0, unnamed = 0, duplicateNames = 0;
  function visit(list: Entity[]) {
    duplicateNames += [...group(list, keyName).values()].filter(es => es.length > 1).length;
    for (const e of list) {
      entities.push(e);
      unnamed += Number(!e.name);
      nested += e.children.length;
      visit(e.children);
    }
  }
  visit(world.entities);
  const top = (key: (e: Entity) => string | undefined, empty: string[] = []) => {
    const grouped = group(entities, key);
    const rows = [...grouped].map(([name, list]) => ({ name, count: list.length }));
    for (const name of empty) if (!grouped.has(name)) rows.push({ name, count: 0 });
    return { rows: rows.sort((a, b) => b.count - a.count || order(a.name, b.name)), omitted: 0 };
  };
  return report(meta, [], headers(emptyWorld(), world), meta.warnings, undefined, {
    population: entities.length, nested, unnamed, duplicateNames,
    layers: top(e => e.layer, [...world.layers]), classes: top(e => e.className), prefabs: top(e => e.prefab),
  });
}

function report(meta: ReportMeta, layers: Layer[], header: Change[], warnings: string[], settings?: { matchRadius: number; moveThreshold: number }, summary?: {
  population: number; nested: number; unnamed: number; duplicateNames: number;
  layers: { rows: { name: string; count: number }[]; omitted: number };
  classes: { rows: { name: string; count: number }[]; omitted: number };
  prefabs: { rows: { name: string; count: number }[]; omitted: number };
}) {
  const { files, ...rest } = meta;
  const totals = { ...counts(), before: 0, after: 0, filesRead: 0, unreadable: 0, filesAdded: 0, filesDeleted: 0, header: header.length };
  for (const l of layers) {
    totals.before += l.before;
    totals.after += l.after;
    for (const k of kinds) totals[k] += l.counts[k];
  }
  for (const f of files) {
    if (f.status === "read") totals.filesRead++;
    if (f.status === "unreadable") totals.unreadable++;
    if (f.status === "file added") totals.filesAdded++;
    if (f.status === "file deleted") totals.filesDeleted++;
  }
  if (summary) totals.after = summary.population;
  const complete = !totals.unreadable;
  const changed = !summary && (header.length > 0 || kinds.some(k => totals[k] > 0) || files.some(f => f.status.endsWith("added") || f.status.endsWith("deleted")));
  return { ...rest, complete, changed, settings, summary, files, header, layers, totals, omitted: {} as Record<string, number>, warnings };
}

export const cutText = (s: string) => s.length > 120 ? s.slice(0, 119).replace(/[\uD800-\uDBFF]$/, "") + "…" : s;
const jsonEscapes = (text: string) => text.replace(/[\u007f-\u009f\u2028\u2029]/g, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
const escaped = (s: string) => jsonEscapes(JSON.stringify(cutText(s)));
export function literal(s: string, table = false) {
  const text = escaped(s);
  const fence = "`".repeat(1 + Math.max(0, ...(text.match(/`+/g) ?? []).map(r => r.length)));
  return fence + (table ? text.replace(/\|/g, "\\|") : text) + fence;
}

type Report = ReturnType<typeof report>;
const headline = (r: Report) => !r.complete
  ? `Incomplete: ${r.totals.unreadable} of ${r.totals.unreadable + r.totals.filesRead} files could not be read`
  : r.summary ? "World summary" : r.changed ? "World changes" : "No changes";
const value = (v: string | Vec | undefined) => typeof v === "string" ? literal(v) : v ? v.join(" ") : "(absent)";
const changeLine = (h: Change) => `- ${literal(h.path)}: ${value(h.before)} → ${value(h.after)}`;
const detailLine = (e: Entry) => [
  `- ${[...e.parents, e.entity].map(s => literal(s)).join(" / ")}${e.descendants ? ` and ${e.descendants} child entities` : ""}`,
  ...Object.entries(e.details ?? {}).map(([k, v]) => `  - ${k}${v.parentRelative ? " (parent-relative)" : ""}: ${value(v.before)} → ${value(v.after)}${v.distance !== undefined ? ` (${v.distance} m)` : ""}`),
  ...(e.properties ?? []).map(h => "  " + changeLine(h)),
  ...(e.omittedProperties ? [`  - and ${e.omittedProperties} more properties`] : []),
].join("\n");

function markdown(r: Report): string {
  const columns = ["before", "after", ...kinds] as const;
  const row = (values: (number | string)[]) => "| " + values.join(" | ") + " |";
  return [
    `# ${headline(r)}`,
    `complete: ${r.complete}; changed: ${r.changed}`,
    ...(["repo", "from", "to", "base"] as const).flatMap(k => r[k] ? [`${k}: ${literal(r[k])}`] : []),
    ...(r.settings ? [`Match radius: ${r.settings.matchRadius} m; move threshold: ${r.settings.moveThreshold} m`] : []),
    `Totals: ${Object.entries(r.totals).map(([k, n]) => `${k}: ${n}`).join("; ")}`,
    ...(!r.layers.length ? [] : [
      "", row(["Layer", ...columns]), row(columns.map(() => "---").concat("---")),
      ...r.layers.map(l => row([literal(l.name, true), l.before, l.after, ...kinds.map(k => l.counts[k])])),
    ]),
    ...r.files.map(f => `- ${f.status} (${f.side}): ${literal(f.path)}${f.reason ? `: ${literal(f.reason)}` : ""}`),
    ...(r.header.length ? ["", "## Header", ...r.header.map(changeLine)] : []),
    ...(r.summary ? [
      `Population: ${r.summary.population}; nested: ${r.summary.nested}; unnamed: ${r.summary.unnamed}; duplicate names: ${r.summary.duplicateNames}`,
      ...(["layers", "classes", "prefabs"] as const).flatMap(k => [`## ${k}`, ...r.summary![k].rows.map(x => `- ${literal(x.name)}: ${x.count}`)]),
    ] : []),
    ...r.layers.flatMap(l => listNames.flatMap(k => l[k].length ? [`## ${literal(l.name)}: ${k}`, ...l[k].map(detailLine)] : [])),
    ...r.warnings.map(w => `- Warning: ${literal(w)}`),
    ...Object.entries(r.omitted).filter(([, n]) => n).map(([k, n]) => `- ${k}: and ${n} more`),
  ].join("\n");
}

export function renderReport(r: Report, format: "markdown" | "json", limit: number): string {
  const output: Report = { ...r, files: [], layers: [], header: [], warnings: [], omitted: {} };
  if (r.summary) output.summary = {
    ...r.summary, layers: { rows: [], omitted: 0 }, classes: { rows: [], omitted: 0 }, prefabs: { rows: [], omitted: 0 },
  };
  const jsonValue = (_: string, v: unknown) => typeof v === "string" ? cutText(v) : v;
  const render = () => format === "markdown" ? markdown(output) : jsonEscapes(JSON.stringify({ title: headline(r), ...output }, jsonValue));
  const max = 256 * 1024;
  const pending: { section: string; put: () => void; undo: () => void }[] = [];
  const add = <T>(section: string, items: T[], target: T[], cap = items.length) => {
    output.omitted[section] = (output.omitted[section] ?? 0) + items.length;
    for (let i = 0; i < Math.min(items.length, cap); i++) {
      pending.push({
        section,
        put: () => { target.push(items[i]); },
        undo: () => { target.pop(); },
      });
    }
  };
  add("unreadable", r.files.filter(f => f.status === "unreadable"), output.files);
  const layers = r.layers.map(l => ({ ...l, added: [], removed: [], moved: [], renamed: [], changed: [] })) as Layer[];
  add("layers", layers, output.layers);
  add("files", r.files.filter(f => f.status !== "unreadable"), output.files);
  add("header", r.header, output.header);
  add("warnings", r.warnings, output.warnings);
  for (const k of ["layers", "classes", "prefabs"] as const) {
    if (r.summary && output.summary) add(`summary.${k}`, r.summary[k].rows, output.summary[k].rows, 50);
  }
  for (const [i, l] of r.layers.entries()) for (const k of listNames) {
    add(k, r.layers[i][k].filter(e => format === "json" || !e.nested), layers[i][k], limit);
  }
  let filled = 0;
  const fill = (n: number) => {
    for (; filled < n; filled++) {
      const p = pending[filled];
      p.put();
      output.omitted[p.section]--;
    }
    while (filled > n) {
      const p = pending[--filled];
      p.undo();
      output.omitted[p.section]++;
    }
  };
  const text = () => {
    if (r.summary && output.summary) for (const k of ["layers", "classes", "prefabs"] as const) output.summary[k].omitted = output.omitted[`summary.${k}`];
    return render();
  };
  fill(pending.length);
  let result = text();
  if (Buffer.byteLength(result) <= max) return result;
  let lo = 0, hi = pending.length;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    fill(mid);
    if (Buffer.byteLength(text()) <= max) lo = mid;
    else hi = mid;
  }
  fill(lo);
  result = text();
  return result;
}
