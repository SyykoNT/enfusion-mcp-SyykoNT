import { parse, serialize, serializeAll, createNode, type EnfusionNode } from "./enfusion-text.js";

export type Reader = (path: string) => string | null;

export const stripGuid = (ref: string) => ref.replace(/^\{[0-9A-Fa-f]{16}\}/, "");

const idProp = (n: EnfusionNode) => n.properties.find((p) => p.key === "ID" && typeof p.value === "string")?.value as string | undefined;
const childKey = (n: EnfusionNode) => n.id ?? idProp(n) ?? `${n.type}|${n.className ?? ""}`;

function clone(n: EnfusionNode): EnfusionNode {
  return {
    ...n,
    properties: n.properties.map((p) => ({ ...p, value: typeof p.value === "string" ? p.value : clone(p.value) })),
    values: [...n.values],
    children: n.children.map(clone),
  };
}

export type MergeEvent =
  | { kind: "set"; path: string; key: string; value: string }
  | { kind: "typeChange"; path: string; from: string; to: string };

const childPath = (path: string, c: EnfusionNode) => (path ? `${path}/` : "") + (c.id ?? c.type);

function report(n: EnfusionNode, path: string, onEvent: (e: MergeEvent) => void): void {
  for (const p of n.properties) if (typeof p.value === "string") onEvent({ kind: "set", path, key: p.key, value: p.value });
  if (n.values.length) onEvent({ kind: "set", path, key: "[]", value: n.values.join(" ") });
  for (const c of n.children) report(c, childPath(path, c), onEvent);
}

export function mergeNode(base: EnfusionNode, over: EnfusionNode, onEvent?: (e: MergeEvent) => void, path = ""): EnfusionNode {
  const out = clone(base);
  if (over.append) {
    out.append = true;
    const quoted = (n: EnfusionNode) => n.values.map((_, k) => n.valuesQuoted?.[k] ?? true);
    out.valuesQuoted = [...quoted(out), ...quoted(over)];
    out.values.push(...over.values);
    if (onEvent && over.values.length) onEvent({ kind: "set", path, key: "[]", value: over.values.join(" ") });
    for (const c of over.children) {
      if (onEvent) report(c, childPath(path, c), onEvent);
      out.children.push(clone(c));
    }
    return out;
  }
  out.type = over.type;
  out.className = over.className ?? out.className;
  out.inheritance = over.inheritance ?? out.inheritance;
  out.append = over.append ?? out.append;
  out.group = over.group ?? out.group;
  for (const p of over.properties) {
    const i = out.properties.findIndex((q) => q.key === p.key);
    const v = { ...p, value: typeof p.value === "string" ? p.value : clone(p.value) };
    if (i >= 0) { const b = out.properties[i]; out.properties[i] = { ...v, pos: b.pos, quoted: v.quoted ?? b.quoted, raw: v.raw ?? b.raw }; }
    else out.properties.push(v);
    if (onEvent && typeof p.value === "string") onEvent({ kind: "set", path, key: p.key, value: p.value });
  }
  if (over.values.length || (out.values.length && !over.properties.length && !over.children.length)) {
    out.values = [...over.values];
    out.valuesQuoted = over.valuesQuoted;
    onEvent?.({ kind: "set", path, key: "[]", value: over.values.join(" ") });
  }
  const inherited = out.children.length;
  const used = new Set<number>();
  for (const c of over.children) {
    const i = out.children.findIndex((d, j) => j < inherited && !used.has(j) && childKey(d) === childKey(c));
    used.add(i);
    const p = childPath(path, c);
    if (i >= 0) {
      const from = out.children[i].className ?? out.children[i].type, to = c.className ?? c.type;
      if (onEvent && from !== to) onEvent({ kind: "typeChange", path: p, from, to });
      out.children[i] = mergeNode(out.children[i], c, onEvent, p);
    } else {
      if (onEvent) report(c, p, onEvent);
      out.children.push(clone(c));
    }
  }
  return out;
}

export function resolveEffective(read: Reader, path: string): { root: EnfusionNode; chain: string[] } | null {
  const chain: string[] = [];
  const load = (p: string, depth: number): EnfusionNode | null => {
    const text = read(p);
    if (text === null || depth > 12) return null;
    chain.push(p);
    const node = parse(text);
    if (node.inheritance) {
      const parent = load(stripGuid(node.inheritance), depth + 1);
      if (parent) return mergeNode(parent, node);
    }
    return node;
  };
  const root = load(stripGuid(path), 0);
  return root ? { root, chain } : null;
}

export interface FlatObject {
  node: EnfusionNode;
  ancestors: EnfusionNode[];
  props: Record<string, string>;
}

const scalarProps = (n: EnfusionNode) =>
  Object.fromEntries(n.properties.filter((p) => typeof p.value === "string").map((p) => [p.key, p.value as string]));

export function flatten(root: EnfusionNode): FlatObject[] {
  const out: FlatObject[] = [{ node: root, ancestors: [], props: scalarProps(root) }];
  const walk = (n: EnfusionNode, anc: EnfusionNode[]) => {
    for (const c of n.children) {
      if (c.id) out.push({ node: c, ancestors: anc, props: scalarProps(c) });
      walk(c, [...anc, c]);
    }
  };
  walk(root, []);
  return out;
}

export function lookup(o: FlatObject, key: string): string | undefined {
  if (key in o.props) return o.props[key];
  for (let i = o.ancestors.length - 1; i >= 0; i--) {
    const v = scalarProps(o.ancestors[i])[key];
    if (v !== undefined) return v;
  }
  return undefined;
}

export function describe(o: FlatObject): string {
  const cls = o.node.className ?? o.node.type;
  for (const k of ["m_eRewardID", "m_iRank", "m_sEntityPrefab", "m_sIdentifier", "m_sFactionKey", "m_eBaseType", "Name", "m_sName"]) {
    const v = lookup(o, k);
    if (v !== undefined) return `${cls} ${o.node.id ?? ""} [${k}=${k === "m_sEntityPrefab" ? stripGuid(v) : v}]`;
  }
  return `${cls} ${o.node.id ?? "(root)"}`;
}

export interface Change {
  object: string;
  property: string;
  from: string | undefined;
  to: string;
}

export type Edit = {
  match: (o: FlatObject) => boolean;
  prime?: (objects: FlatObject[]) => void;
  property: string;
  value: string | ((current: string | undefined) => string | null);
};

export function buildDelta(effective: EnfusionNode, edits: Edit[]): { delta: EnfusionNode; changes: Change[] } {
  const delta = createNode(effective.type, { inheritance: effective.inheritance });
  delta.className = effective.className;
  const changes: Change[] = [];
  const objects = flatten(effective);

  const ensurePath = (chain: EnfusionNode[]): EnfusionNode => {
    let cur = delta;
    for (const n of chain) {
      let next = cur.children.find((c) => childKey(c) === childKey(n));
      if (!next) {
        next = createNode(n.type, { id: n.id });
        next.className = n.className;
        const id = n.id === undefined ? n.properties.find((p) => p.key === "ID" && typeof p.value === "string") : undefined;
        if (id) next.properties.push({ key: id.key, value: id.value, quoted: id.quoted });
        cur.children.push(next);
      }
      cur = next;
    }
    return cur;
  };

  for (const edit of edits) {
    edit.prime?.(objects);
    for (const o of objects) {
      if (!edit.match(o)) continue;
      const from = o.props[edit.property];
      const to = typeof edit.value === "function" ? edit.value(from) : edit.value;
      if (to === null || to === from) continue;
      const target = o.ancestors.length === 0 && o.node === effective ? delta : ensurePath([...o.ancestors, o.node]);
      const i = target.properties.findIndex((p) => p.key === edit.property);
      const quoted = o.node.properties.find((p) => p.key === edit.property)?.quoted;
      if (i >= 0) target.properties[i] = { key: edit.property, value: to, quoted };
      else target.properties.push({ key: edit.property, value: to, quoted });
      o.props[edit.property] = to;
      const label = describe(o);
      const prev = changes.find((c) => c.object === label && c.property === edit.property);
      if (prev) prev.to = to; else changes.push({ object: label, property: edit.property, from, to });
    }
  }
  return { delta, changes };
}

export function mergeOverride(existingText: string | null, delta: EnfusionNode): string {
  if (!existingText) return serialize(delta);
  const bom = existingText.startsWith("﻿") ? "﻿" : "";
  const eol = existingText.includes("\r\n") ? "\r\n" : "\n";
  const end = existingText.endsWith("\n") ? eol : "";
  return bom + serializeAll([mergeNode(parse(existingText), delta)], eol) + end;
}

export function overrideMeta(guid: string, path: string): string {
  return `MetaFileClass {\n Name "{${guid}}${path}"\n}\n`;
}

export function entityTemplateMeta(guid: string, path: string): string {
  const platforms = ["PC", "XBOX_ONE", "XBOX_SERIES", "PS4", "PS5", "HEADLESS", "Xbox"];
  const blocks = platforms.map((p, i) => `  EntityTemplateResourceClass ${p}${i ? " : PC" : ""} {\n  }\n`).join("");
  return `MetaFileClass {\n Name "{${guid}}${path}"\n Configurations {\n${blocks} }\n}\n`;
}

export function worldMeta(guid: string, path: string): string {
  const platforms = ["PC", "XBOX_ONE", "XBOX_SERIES", "PS4", "PS5", "HEADLESS"];
  const blocks = platforms.map((p, i) => `  ENTResourceClass ${p}${i ? " : PC" : ""} {\n  }\n`).join("");
  return `MetaFileClass {\n Name "{${guid}}${path}"\n Configurations {\n${blocks} }\n}`;
}

export function scaleNumber(current: string | undefined, factor: number, fallback?: number): string | null {
  const n = current !== undefined ? Number(current) : fallback;
  if (n === undefined || Number.isNaN(n)) return null;
  const isInt = current === undefined ? Number.isInteger(n) : !/[.eE]/.test(current);
  const v = n * factor;
  return isInt ? String(Math.round(v)) : String(Math.round(v * 1000) / 1000);
}
