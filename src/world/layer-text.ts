import { parse, parseAll, type EnfusionNode, type EnfusionProperty } from "../formats/enfusion-text.js";
import { levenshtein } from "../utils/fuzzy.js";

const tokens = /\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\"|\\(?!")|[^"\\\n])*"|[{}:]|[^\s"{}:]+/g;
const axis = ["angleX", "angleY", "angleZ"];
type Span = { start: number; end: number };
type Block = Span & { children: Block[] };
type Edit = Span & { text: string };
type Property = Span & { parsed: EnfusionProperty };
type Entity = {
  layer: Layer; start: number; end: number; open: number; properties: Property[];
  class: string; name?: string; prefab?: string; group?: Entity;
  parent?: Entity; blockKeys: string[];
};

const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
const lineStart = (text: string, at: number) => at === 0 ? 0 : text.lastIndexOf("\n", at - 1) + 1;
const lineEnd = (text: string, at: number) => { const n = text.indexOf("\n", at); return n < 0 ? text.length : n + 1; };
const ending = (text: string) => /\r?\n$/.exec(text)?.[0];
const location = (e: Entity, at = e.start) => `${e.layer.file}:${e.layer.lineAt(at)}`;
const normalized = (text: string) => text.replace(/\r\n/g, "\n");
const ignored = (token: string) => /^\s/.test(token) || token.startsWith("//") || token.startsWith("/*");
function lowerBound(sorted: number[], value: number) {
  let lo = 0, hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export class Layer {
  readonly entities: Entity[] = [];
  readonly edits: Edit[] = [];
  private readonly eol: string;
  private readonly newlines: number[];

  constructor(readonly file: string, readonly text: string, private readonly original = Buffer.from(text)) {
    this.eol = /\r?\n/.exec(text)?.[0] ?? "\n";
    this.newlines = [...text.matchAll(/\n/g)].map(m => m.index);
    const roots = parseAll(text);
    const source = normalized(text);
    const offsets: number[] = [];
    for (let i = 0; i < text.length; i++) {
      offsets.push(i);
      if (text[i] === "\r" && text[i + 1] === "\n") i++;
    }
    offsets.push(text.length);
    const starts: number[] = [];
    const root: Block = { start: -1, end: source.length, children: [] };
    const stack = [root];
    for (const { 0: value, index } of source.matchAll(tokens)) {
      if (ignored(value)) continue;
      starts.push(index);
      const block = stack.at(-1)!;
      if (value === "{") {
        const child = { start: index, end: 0, children: [] };
        block.children.push(child);
        stack.push(child);
      } else if (value === "}") {
        block.end = index + 1;
        stack.pop();
      }
    }
    const locate = (node: EnfusionNode, block: Block, parent?: Entity, group?: Entity) => {
      const head = node.raw!.head;
      const start = block.start + 1 - head.length;
      if (source.slice(start, block.start + 1) !== head || !block.end) throw new Error("Cannot locate entity block");
      const entity: Entity = {
        layer: this, start: offsets[start], end: offsets[block.end], open: offsets[block.start] + 1,
        class: group?.class ?? node.type, prefab: group?.prefab ?? node.inheritance, parent,
        name: node.id && !/^(?:\{[a-f\d]{16}\}|[a-f\d]{16})$/i.test(node.id) ? node.id : undefined,
        group, properties: [], blockKeys: node.children.map(child => child.type),
      };
      let cursor = block.start + 1, childIndex = 0;
      for (const member of [...node.properties, ...node.children].sort((a, b) => a.pos! - b.pos!)) {
        if ("key" in member) {
          const raw = member.raw!.text;
          const at = starts[lowerBound(starts, cursor)];
          if (!source.startsWith(raw, at) || at + raw.length >= block.end) throw new Error(`Cannot locate ${member.key}`);
          cursor = at + raw.length;
          entity.properties.push({ start: offsets[at], end: offsets[cursor], parsed: member });
        } else {
          const child = block.children[childIndex++];
          cursor = child.end;
        }
      }
      if (node.group) node.children.forEach((n, i) => locate(n, block.children[i], parent, entity));
      else {
        this.entities.push(entity);
        node.children.forEach((n, i) => {
          if (n.type === "" && !n.id) n.children.forEach((c, j) => locate(c, block.children[i].children[j], entity));
        });
      }
    };
    if (stack.length !== 1 || roots.length !== root.children.length) throw new Error("Cannot locate layer blocks");
    roots.forEach((n, i) => locate(n, root.children[i]));
  }

  lineAt(offset: number) {
    return lowerBound(this.newlines, offset) + 1;
  }

  replace(start: number, end: number, text: string) {
    if (this.text.slice(start, end) !== text) this.edits.push({ start, end, text });
  }

  remove({ start, end }: Span) {
    const first = lineStart(this.text, start), last = lineEnd(this.text, end);
    const prefix = this.text.slice(first, start);
    if (/^[ \t\uFEFF]*$/.test(prefix) && /^\s*$/.test(this.text.slice(end, last))) {
      const previous = first > 0 && !ending(this.text) && last === this.text.length
        ? ending(this.text.slice(0, first))!.length : 0;
      this.replace(first + (prefix.startsWith("\uFEFF") ? 1 : 0) - previous, last, "");
    } else this.replace(start, end, "");
  }

  insert(e: Entity, text: string, after?: Span) {
    const anchor = after?.end ?? e.open;
    const end = lineEnd(this.text, anchor);
    const rest = this.text.slice(anchor, end);
    const eol = this.endingAt(anchor);
    const padAt = after?.start ?? e.properties[0]?.start ?? e.start;
    const pad = this.indentAt(padAt)
      + (after || e.properties.length ? "" : " ");
    if (/^[ \t]*(?:\/\/[^\n]*)?\r?\n$/.test(rest)) this.replace(end, end, pad + text + eol);
    else this.replace(anchor, anchor, eol + pad + text + eol);
  }

  private indentAt(at: number) {
    return /^[ \t]*/.exec(this.text.slice(lineStart(this.text, at)).replace(/^\uFEFF/, ""))![0];
  }

  private endingAt(at: number) {
    const last = this.text.indexOf("\n", at);
    const n = last < 0 ? this.newlines.at(-1) : last;
    return n === undefined ? this.eol : this.text[n - 1] === "\r" ? "\r\n" : "\n";
  }

  append(text: string, into?: Entity) {
    if (into) {
      const last = this.entities.filter(e => e.group === into.group).at(-1)!;
      const eol = this.endingAt(last.end);
      const pad = this.indentAt(last.start);
      const body = normalized(text).trim().split("\n").map(line => line ? pad + line : "").join(eol);
      const end = lineEnd(this.text, last.end);
      const rest = this.text.slice(last.end, end);
      if (/^[ \t]*(?:\/\/[^\n]*)?\r?\n$/.test(rest)) this.replace(end, end, body + eol);
      else this.replace(last.end, last.end, eol + body + eol);
      return;
    }
    const end = this.text.length;
    if (!end || this.text === "\uFEFF") return this.replace(end, end, text);
    const tail = ending(this.text);
    const eol = this.endingAt(end);
    this.replace(end, end, (tail ? "" : eol) + normalized(text).replace(/\n+$/, "").replaceAll("\n", eol) + (tail ?? ""));
  }

  plan() {
    const blocks: (Span & { edits: Edit[] })[] = [];
    const parts: Buffer[] = [];
    let cursor = 0, byteCursor = 0;
    const edits = this.edits.sort((a, b) => a.start - b.start);
    for (const e of edits) {
      if (e.start < cursor) throw new Error("Overlapping layer edits");
      const start = byteCursor + Buffer.byteLength(this.text.slice(cursor, e.start));
      parts.push(this.original.subarray(byteCursor, start), Buffer.from(e.text));
      byteCursor = start + Buffer.byteLength(this.text.slice(e.start, e.end));
      cursor = e.end;
      const first = lineStart(this.text, e.start);
      const end = e.end === lineStart(this.text, e.end) && (e.start !== e.end || ending(e.text) || e.end === this.text.length)
        ? e.end : lineEnd(this.text, e.end);
      const previous = blocks.at(-1);
      if (previous && first <= previous.end) {
        previous.end = Math.max(previous.end, end);
        previous.edits.push(e);
      } else blocks.push({ start: first, end, edits: [e] });
    }
    const bytes = Buffer.concat([...parts, this.original.subarray(byteCursor)]);
    parseAll(bytes.toString("utf8"));
    let diff = "", changedLines = 0, oldLine = 0, shift = 0, from = 0;
    const mark = (line: string, sign: string) => sign + line + (ending(line) ? "" : "\n\\ No newline at end of file\n");
    for (const block of blocks) {
      oldLine += lines(this.text.slice(from, block.start)).length;
      const before = lines(this.text.slice(block.start, block.end));
      let next = "", at = block.start;
      for (const e of block.edits) {
        next += this.text.slice(at, e.start) + e.text;
        at = e.end;
      }
      const after = lines(next + this.text.slice(at, block.end));
      const a = oldLine + Number(!!before.length), b = oldLine + shift + Number(!!after.length);
      diff += `@@ -${a},${before.length} +${b},${after.length} @@\n`
        + before.map(l => mark(l, "-")).join("") + after.map(l => mark(l, "+")).join("");
      changedLines += Math.max(before.length, after.length);
      shift += after.length - before.length;
      oldLine += before.length;
      from = block.end;
    }
    return { bytes, changedLines, diff: diff && `--- a/${this.file}\n+++ b/${this.file}\n${diff}` };
  }
}

export function address(entities: Entity[], name: string) {
  const named = entities.filter(e => e.name === name);
  const addressable = named.filter(e => !e.parent);
  const matches = addressable.length ? addressable : named;
  if (matches.length > 1) throw new Error(`Ambiguous entity ${name}: ${matches.map(location).join(", ")}`);
  if (!matches.length) {
    const nearest = [...new Set(entities.flatMap(e => e.name && !e.parent ? [e.name] : []))]
      .map(n => ({ n, d: levenshtein(name, n) })).sort((a, b) => a.d - b.d).slice(0, 5).map(({ n }) => n);
    throw new Error(`No entity named ${name}.${nearest.length ? ` Nearest names: ${nearest.join(", ")}` : ""}`);
  }
  return matches[0];
}

function property(e: Entity, key: string) {
  const props = e.properties.filter(p => p.parsed.key === key);
  const blocks = e.blockKeys.filter(k => k === key).length;
  if (props.length + blocks > 1) throw new Error(`${props.map(p => location(e, p.start)).join(", ") || location(e)}: duplicate ${key} on ${e.name ?? e.class}`);
  if (blocks) throw new Error(`${location(e)}: ${key} is a block on ${e.name ?? e.class}`);
  return props[0];
}

const valueOf = (p?: Property) => p?.parsed.value as string | undefined;
const numberText = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const finiteDecimal = (v: string) => numberText.test(v) && Number.isFinite(Number(v));
function numbers(e: Entity, p: Property, count: number) {
  const parts = valueOf(p)!.split(" ");
  if (p.parsed.quoted || parts.length !== count || !parts.every(finiteDecimal)) {
    throw new Error(`${location(e, p.start)}: invalid ${p.parsed.key} on ${e.name ?? e.class}`);
  }
  return parts.map(Number);
}

function angles(e: Entity) {
  const tuple = property(e, "angles"), singles = axis.map(k => property(e, k));
  const single = singles.some(Boolean);
  const form = tuple ? single ? "both" : "angles" : single ? "single-axis" : "none";
  const [pitch, yaw, roll] = tuple ? numbers(e, tuple, 3) : singles.map(p => p ? numbers(e, p, 1)[0] : 0);
  return { form, pitch, yaw, roll, tuple, singles };
}

const transformKeys = new Set(["coords", "angles", ...axis]);
function transformConflict(e: Entity) {
  const props = e.properties.filter(p => transformKeys.has(p.parsed.key));
  const mixed = props.some(p => p.parsed.key === "angles") && props.some(p => axis.includes(p.parsed.key));
  const keys = props.map(p => p.parsed.key).concat(e.blockKeys.filter(k => transformKeys.has(k)));
  const duplicate = keys.find((k, i) => keys.indexOf(k) !== i);
  return mixed ? "both angle forms" : duplicate ? `duplicate ${duplicate}` : undefined;
}

export function describeEntity(e: Entity) {
  const common = {
    file: e.layer.file, line: e.layer.lineAt(e.start), class: e.class, name: e.name,
    prefab: e.prefab, group: e.group && { class: e.group.class, prefab: e.group.prefab }, parent: e.parent?.name,
    scale: valueOf(e.properties.find(p => p.parsed.key === "scale")),
  };
  const transforms = e.properties.filter(p => transformKeys.has(p.parsed.key));
  const coords = transforms.find(p => p.parsed.key === "coords");
  const text = e.layer.text;
  const rawTransforms = transforms.map(p => ({
    line: e.layer.lineAt(p.start),
    text: text.slice(lineStart(text, p.start), lineEnd(text, p.end)).replace(/\r?\n$/, ""),
  }));
  const angleForm = transforms.some(p => p.parsed.key === "angles")
    ? transforms.some(p => axis.includes(p.parsed.key)) ? "both" : "angles"
    : transforms.some(p => axis.includes(p.parsed.key)) ? "single-axis" : "none";
  const raw = { ...common, coords: coords && rawValue(e, coords), angleForm };
  if (transformConflict(e)) return { ...raw, ambiguous: true, rawTransforms };
  try {
    if (coords) numbers(e, coords, 3);
    const { pitch, yaw, roll } = angles(e);
    return { ...raw, pitch, yaw, roll };
  } catch { return { ...raw, rawTransforms }; }
}

const valueOffset = (e: Entity, p: Property) => {
  let key = true;
  for (const m of e.layer.text.slice(p.start, p.end).matchAll(tokens)) {
    if (ignored(m[0])) continue;
    if (!key) return p.start + m.index;
    key = false;
  }
  throw new Error(`Cannot locate value of ${p.parsed.key}`);
};
const rawValue = (e: Entity, p: Property) => e.layer.text.slice(valueOffset(e, p), p.end);

function ownLine(e: Entity, p: Property) {
  const { text } = e.layer;
  if (!/^[ \t\uFEFF]*$/.test(text.slice(lineStart(text, p.start), p.start)) ||
      !/^[ \t]*\r?\n?$/.test(text.slice(p.end, lineEnd(text, p.end))) ||
      /[\r\n]/.test(text.slice(p.start, p.end)) ||
      !/^[A-Za-z_][A-Za-z0-9_]*[ \t]+$/.test(text.slice(p.start, valueOffset(e, p))) ||
      [...rawValue(e, p).matchAll(tokens)].some(([token]) => token.startsWith("//") || token.startsWith("/*"))) {
    throw new Error(`${location(e, p.start)}: ${p.parsed.key} must be alone on one line`);
  }
}

export function editProperty(e: Entity, action: "set" | "add" | "remove", key: string, value?: string) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error("Property must be one identifier");
  const p = property(e, key);
  if (!p && action !== "add") throw new Error(`No property ${key} on ${e.name}.${action === "set" ? " Use add." : ""}`);
  if (p && action === "add") throw new Error(`Property ${key} already exists on ${e.name}. Use set.`);
  if (p) ownLine(e, p);
  if (p?.parsed.quoted && /[{}]/.test(valueOf(p)!)) throw new Error(`${location(e, p.start)}: ${key} contains quoted braces`);
  if (action === "remove") return e.layer.remove(p!);
  if (value === undefined || !value.trim() || /[\r\n]/.test(value)) throw new Error("Supply one property's value on a single line");
  const v = value.trim();
  const invalid = "Supply exactly one Enfusion property value";
  if (!/^"(?:\\"|\\(?!")|[^"\\])*"$/.test(v) &&
      !/^[^\s{}"]+$/.test(v) && !v.split(/[ \t]+/).every(finiteDecimal)) throw new Error(invalid);
  const node = parse(`Entity {\n ${key} ${v}\n}`);
  const [next] = node.properties;
  if (node.children.length || node.properties.length !== 1 || next.key !== key ||
      next.raw?.text !== `${key} ${v}`) throw new Error(invalid);
  if (!p) return e.layer.insert(e, next.raw.text);
  if (next.value === p.parsed.value && next.quoted === p.parsed.quoted) return;
  e.layer.replace(valueOffset(e, p), p.end, v);
}

const normYaw = (angle: number) => {
  const r = angle % 360;
  return r > 180 ? r - 360 : r <= -180 ? r + 360 : r;
};
function format(next: number, raw: string) {
  if (next === Number(raw) && raw !== "") return raw;
  if (!Number.isFinite(next)) throw new Error("Rotation result is not finite");
  const pad = /\.(\d*)/.exec(raw)?.[1].length ?? 0;
  const digits = Math.max(3, pad);
  const [coefficient, exponent = "0"] = Math.abs(next).toString().split("e");
  const [integer, fraction = ""] = coefficient.split(".");
  const magnitude = integer + fraction;
  const end = magnitude.length + Number(exponent) + digits - fraction.length;
  const units = BigInt(end <= 0 ? "0" : magnitude.slice(0, end).padEnd(end, "0"))
    + BigInt(end >= 0 && Number(magnitude[end]) >= 5);
  const rounded = units.toString().padStart(digits + 1, "0");
  const tail = rounded.slice(-digits).replace(/0+$/, "").padEnd(pad, "0");
  return `${next < 0 && units !== 0n ? "-" : ""}${rounded.slice(0, -digits)}${tail ? "." + tail : ""}`;
}

function updateNumbers(e: Entity, p: Property, changes: (number | undefined)[]) {
  let i = 0;
  const start = valueOffset(e, p);
  const next = rawValue(e, p).replace(tokens, raw => {
    if (ignored(raw)) return raw;
    const n = changes[i++];
    return n === undefined ? raw : format(n, raw);
  });
  e.layer.replace(start, p.end, next);
}

function refuseNested(e: Entity) {
  if (e.parent) throw new Error(`${e.name} is nested inside ${e.parent.name ?? e.parent.class}; its coords are local`);
}

function rotateCoords(e: Entity) {
  refuseNested(e);
  const conflict = transformConflict(e);
  if (conflict) {
    const at = e.properties.filter(p => transformKeys.has(p.parsed.key) &&
      (conflict !== "both angle forms" || p.parsed.key !== "coords"));
    throw new Error(`${e.name} has ${conflict} at ${at.map(p => location(e, p.start)).join(", ") || location(e)}`);
  }
  const coords = property(e, "coords");
  if (!coords) throw new Error(`${e.name} has no coords`);
  return { coords, xyz: numbers(e, coords, 3) };
}

export function rotate(entities: Entity[], names: string[], about: string, yaw: number) {
  if (!Number.isFinite(yaw) || yaw === 0) throw new Error("Yaw must be finite and non-zero");
  if (new Set(names).size !== names.length) throw new Error("Duplicate rotate names");
  const pair = about.trim().split(/\s+/);
  const pivot = entities.some(e => e.name === about) || !/\s/.test(about.trim())
    ? address(entities, about) : undefined;
  let x: number, z: number;
  if (pivot) {
    [x, , z] = rotateCoords(pivot).xyz;
    angles(pivot);
  } else {
    if (pair.length !== 2 || !pair.every(finiteDecimal)) throw new Error("Pivot coords must be two finite decimal numbers");
    [x, z] = pair.map(Number);
  }
  const angle = normYaw(yaw), radians = angle * Math.PI / 180;
  const sin = angle % 90 ? Math.sin(radians) : angle === 180 ? 0 : Math.sign(angle);
  const cos = angle % 90 ? Math.cos(radians) : angle === 180 ? -1 : 0;
  for (const name of names) {
    const e = address(entities, name);
    const { coords, xyz } = rotateCoords(e);
    const a = angles(e);
    if (a.pitch || a.roll) throw new Error(`${name} has nonzero pitch or roll`);
    if (!angle) continue;
    if (e !== pivot) {
      const dx = xyz[0] - x, dz = xyz[2] - z;
      const shiftX = dx * (cos - 1) + dz * sin, shiftZ = -dx * sin + dz * (cos - 1);
      if (shiftX !== 0 || shiftZ !== 0) {
        ownLine(e, coords);
        updateNumbers(e, coords, [shiftX === 0 ? undefined : x + dx * cos + dz * sin, undefined,
          shiftZ === 0 ? undefined : z - dx * sin + dz * cos]);
      }
    }
    const next = normYaw(normYaw(a.yaw) + angle);
    const existing = a.tuple ?? a.singles[1];
    ownLine(e, existing ?? coords);
    if (a.tuple) updateNumbers(e, a.tuple, [undefined, next, undefined]);
    else if (existing) updateNumbers(e, existing, [next]);
    else e.layer.insert(e, `angleY ${format(next, "")}`, coords);
  }
}
