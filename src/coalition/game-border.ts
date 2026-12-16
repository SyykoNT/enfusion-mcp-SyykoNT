import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseAll, type EnfusionNode } from "../formats/enfusion-text.js";
import { parsePakIndex } from "../pak/reader.js";
import { pakSig, vfsOf, type Layer } from "../pak/stack.js";
import { isContained, realPathOf, validateFilename } from "../utils/safe-path.js";

export const STOCK_BORDER = "{318DDE6633C34CF1}PrefabsMissionMaking/GameBorders/GameBorder.et";
export const LOBBY_BORDER_FILE = "Scripts/Game/Systems/Core/Entities/GameBorders/COA_BorderBase.c";
export const LOBBY_BORDER_BLOB = "dcdd829e85d1352297a8036bba4d747e2b2a47dd";
const UNIT = 1_000_000_000n;
const MAX_BYTES = 16 * 1024 * 1024;
export const MAX_POINTS = 1024;
export type Point = readonly [bigint, bigint];
type Verdict = "pass" | "fail" | "incomplete";
type Rule = { rule: number; status: Verdict; detail: string };
export type Placement = { prefab?: string; override?: string };
type CheckedBorder = {
  id: string; name: string; status: Verdict; points: Point[]; rules: Rule[]; reversed?: boolean; placement?: Placement;
};
type Border = CheckedBorder | { id: string; name: string; status: "refused"; error: string };
export type Scan = { borders: Border[]; errors: string[]; notes: string[] };
export const emptyScan = (): Scan => ({ borders: [], errors: [], notes: [] });
export const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);

export function scaled(value: string | number): bigint {
  const text = String(value);
  const m = /^([+-]?)(\d{0,7})(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text);
  if (!m || m[0] !== text || !(m[2] || m[3]) || Math.abs(Number(m[4] ?? 0)) > 9) {
    throw new Error("Expected a decimal with at most 7 integer digits, 9 fractional places and exponent from -9 to 9");
  }
  const frac = m[3] ?? "";
  const digits = (m[2] + frac).replace(/([1-9])0*$/, "$1");
  if (!/[1-9]/.test(digits)) return 0n;
  const power = 9 + Number(m[4] ?? 0) + m[2].length - digits.length;
  if (power < 0) throw new Error("Expected at most 9 fractional places after normalising");
  return (m[1] === "-" ? -1n : 1n) * BigInt(digits) * 10n ** BigInt(power);
}

const abs = (v: bigint) => v < 0n ? -v : v;
export function decimal(v: bigint, places = 9): string {
  const digits = abs(v).toString().padStart(places + 1, "0");
  const fraction = digits.slice(-places).replace(/0+$/, "");
  return (v < 0n ? "-" : "") + digits.slice(0, -places) + (fraction ? "." + fraction : "");
}
const pointText = (p: Point) => `(${p.map((v) => decimal(v)).join(", ")})`;
const min = (values: bigint[]) => values.reduce((a, b) => a < b ? a : b);
const origin: Point = [0n, 0n];
const equal = (a: Point, b: Point) => a[0] === b[0] && a[1] === b[1];
const cross = (a: Point, b: Point, c: Point) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
const between = (a: bigint, b: bigint, p: bigint) => (a <= p && p <= b) || (b <= p && p <= a);
const onSegment = (a: Point, b: Point, p: Point) =>
  cross(a, b, p) === 0n && between(a[0], b[0], p[0]) && between(a[1], b[1], p[1]);
const opposite = (a: bigint, b: bigint) => (a < 0n && b > 0n) || (a > 0n && b < 0n);
const hits = (a: Point, b: Point, c: Point, d: Point) =>
  (opposite(cross(a, b, c), cross(a, b, d)) && opposite(cross(c, d, a), cross(c, d, b))) ||
  onSegment(a, b, c) || onSegment(a, b, d) || onSegment(c, d, a) || onSegment(c, d, b);
const overlaps = (a: Point, b: Point, c: Point) =>
  !equal(a, b) && !equal(b, c) && (onSegment(a, b, c) || onSegment(b, c, a));
const distance = (a: Point, b: Point) => abs(a[0] - b[0]) + abs(a[1] - b[1]);
const edgeDistances = ([x, z]: Point, size?: Point) => size ? [x, z, size[0] - x, size[1] - z] : [x, z];
const insetWidth = 50n * UNIT;
const close = UNIT / 10n;
const sum = ([x, z]: Point) => x + z;
const alongFrame = ([x, z]: Point) => x === 0n || z === 0n;
const signedArea = (points: Point[]) => points.reduce(
  (a, p, i) => a + cross(points[0], p, points[(i + 1) % points.length]), 0n,
);
const bridgeHits = (first: Point, a: Point, b: Point, incident: boolean) => incident
  ? overlaps(origin, first, equal(first, a) ? b : a) : hits(origin, first, a, b);

export function checkBorder(id: string, name: string, points: Point[], size?: Point, placement?: Placement, reversed = true): CheckedBorder {
  const first = points[0];
  const count = points.length;
  const next = (i: number) => (i + 1) % count;
  const end = (i: number) => points[next(i)];
  const label = (i: number) => `E${i + 1}`;
  const area = signedArea(points);
  const southwest = min(points.map(sum));
  const firstDistance = min(edgeDistances(first, size).map(abs));
  const clearance = points.map((p) => min(edgeDistances(p, size)));
  const edgeClearance = clearance.map((d, i) => min([d, clearance[next(i)]]));
  const bridge: string[] = [], crossings: string[] = [];
  let nearest = distance(first, points[1]), nearestPair = "P1/P2";
  for (let i = 0; i < count; i++) {
    const a = points[i], b = end(i);
    if (bridgeHits(first, a, b, i === 0 || i === count - 1)) {
      bridge.push(label(i));
    }
    if (equal(a, b)) crossings.push(`${label(i)} has zero length`);
    if (overlaps(a, b, end(next(i)))) crossings.push(`${label(i)}/${label(next(i))} overlap`);
    const d = distance(a, b);
    if (d < nearest) { nearest = d; nearestPair = `P${i + 1}/P${next(i) + 1}`; }
    for (let j = i + 1; j < count; j++) {
      if (j !== i + 1 && !(i === 0 && j === count - 1) && hits(a, b, points[j], end(j))) {
        if (crossings.length < 12) crossings.push(`${label(i)}/${label(j)} touch or cross`);
      }
    }
  }
  const rule = (rule: number, pass: boolean, detail: string, known = true): Rule =>
    ({ rule, status: !pass ? "fail" : known ? "pass" : "incomplete", detail });
  const inset = (n: number, values: bigint[], item: (i: number) => string) => rule(
    n, min(values) >= insetWidth,
    `min clearance ${decimal(min(values))} m (need >=50 m); ${size ? `map ${pointText(size)} m` : "east/north unknown"}`
      + values.map((d, i) => d < 50n * UNIT ? `; ${item(i)}: ${decimal(d)} m` : "").join(""), !!size,
  );
  const rules = [
    placement ? rule(1, placement.prefab?.toLowerCase() === STOCK_BORDER.toLowerCase() && placement.override === undefined,
      `prefab ${placement.prefab ?? "(none)"}; m_bReversed ${placement.override === undefined ? "unset" : `override ${placement.override}`}`)
      : rule(1, true, `No placement to check; assumed ${reversed ? "reversed" : "not reversed"}.`, false),
    rule(2, area < 0n, `signed area ${decimal(area * 5n, 19)} m^2 (need <0)`),
    rule(3, sum(first) === southwest && firstDistance > UNIT && !bridge.length && !alongFrame(first),
      `first ${pointText(first)}, x+z=${decimal(sum(first))}, minimum=${decimal(southwest)}; `
        + `${decimal(firstDistance)} m from nearest known map edge (need >1 m)`
        + (size ? "" : "; east/north unknown")
        + (alongFrame(first) ? "; bridge runs along the west or south map edge" : "")
        + (bridge.length ? `; bridge touches or crosses ${bridge.join(", ")}` : ""), !!size),
    inset(4, clearance, (i) => `P${i + 1} ${pointText(points[i])}`),
    rule(5, nearest >= close, `min L1 distance ${decimal(nearest)} m (${nearestPair}; need >=0.1 m)`
      + (nearest < 10n * UNIT ? "; WARNING: pair closer than 10 m" : "")),
    inset(6, edgeClearance, label),
    rule(7, !crossings.length, `${count} edges${crossings.length ? `; ${crossings.join(", ")}` : "; no crossing, overlap or zero-length edge"}`),
  ];
  const status = rules.some((r) => r.status === "fail") ? "fail" : rules.some((r) => r.status === "incomplete") ? "incomplete" : "pass";
  return { id, name, status, rules, points, placement, reversed: placement ? undefined : reversed };
}

export function fixBorder(border: CheckedBorder, size?: Point): { border: CheckedBorder; changes: string[] } {
  const changes: string[] = [];
  const drop = (p: Point) => changes.push(`Dropped ${pointText(p)} (closer than 0.1 m).`);
  const dedupe = (input: Point[]) => {
    const kept: Point[] = [];
    for (const p of input) {
      const previous = kept.at(-1);
      if (previous && distance(previous, p) < close) drop(p);
      else kept.push(p);
    }
    if (kept.length > 1 && distance(kept[0], kept.at(-1)!) < close) drop(kept.pop()!);
    return kept;
  };
  let points = dedupe(border.points);
  if (signedArea(points) > 0n) {
    points.reverse();
    changes.push("Reversed to clockwise winding.");
  }
  if (size) {
    if (size.some((v) => v <= 2n * insetWidth)) throw new Error("map too small for the 50 m inset");
    const clamp = (v: bigint, max: bigint) => v < insetWidth ? insetWidth : v > max - insetWidth ? max - insetWidth : v;
    points = points.map((p) => {
      const moved: Point = [clamp(p[0], size[0]), clamp(p[1], size[1])];
      if (!equal(p, moved)) changes.push(`Moved ${pointText(p)} to ${pointText(moved)} (50 m inset).`);
      return moved;
    });
  }
  points = dedupe(points);
  if (points.length < 3) throw new Error("fewer than three points after fix");
  const southwest = min(points.map(sum));
  const clear = points.findIndex((p, i) => sum(p) === southwest && !alongFrame(p) &&
    !points.some((a, j) => {
      const k = (j + 1) % points.length;
      return bridgeHits(p, a, points[k], i === j || i === k);
    }));
  const start = clear >= 0 ? clear : points.findIndex((p) => sum(p) === southwest);
  if (start) {
    points = [...points.slice(start), ...points.slice(0, start)];
    changes.push(`Rotated start to ${pointText(points[0])}.`);
  }
  const fixed = checkBorder(border.id, border.name, points, size, border.placement, border.reversed);
  const r1 = fixed.rules[0];
  r1.detail = `placement unchanged; ${r1.detail}`;
  for (const rule of fixed.rules) {
    if (rule.status === "fail") rule.detail += "; fix cannot repair this without a shape change";
  }
  return { border: fixed, changes: changes.length ? changes : ["nothing to fix"] };
}

export function lobbyRing(points: Point[], size: Point, reversed: boolean): Point[] {
  const kept: Point[] = [];
  for (let i = 0; i < points.length; i++) {
    if (i + 1 === points.length || distance(points[i], points[i + 1]) >= close) kept.push(points[i]);
  }
  return reversed && kept.length ? [kept[0], origin, [size[0], 0n], size, [0n, size[1]], origin, ...kept] : kept;
}

export const BORDER_PREVIEW_TITLE = "PREVIEW, NOT PROOF: the engine's fill rule is undocumented; only the in-game look (rule 8) proves the shading";
export const BORDER_PREVIEW_LIMIT = "Screen-size point culling (2.1 px) and the 0.1 px nudge are not modelled.";

export function renderBorder(border: CheckedBorder, size: Point, warning?: string): { svg: string; reversal: string } {
  const override = border.placement?.override?.toLowerCase();
  if (override !== undefined && !["0", "1", "false", "true"].includes(override)) {
    throw new Error("m_bReversed: expected 0 or 1 (or false or true)");
  }
  const reversed = border.reversed ?? (override !== "0" && override !== "false");
  const reversal = `${border.placement ? "Effective" : "Assumed"} shading: ${reversed ? "reversed" : "not reversed"}.`;
  const ring = lobbyRing(border.points, size, reversed);
  const outline = reversed ? ring.slice(6) : ring;
  const vertices = (points: Point[]) => points.map(([x, z]) => `${decimal(x)},${decimal(size[1] - z)}`).join(" ");
  const [width, height] = size.map((v) => decimal(v));
  const hasInset = size.every((v) => v > 2n * insetWidth);
  const escape = (text: string) => text.replace(/[^\x09\x0A\x0D\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "\uFFFD")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const line = (x: number, y: number, text: string) => `<text x="${x}" y="${y}">${escape(text)}</text>`;
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="820" height="590" viewBox="0 0 820 590">',
    `<title>${escape(BORDER_PREVIEW_TITLE)}</title>`,
    '<rect width="820" height="590" fill="white"/>',
    '<g fill="#111" font-family="sans-serif" font-size="12">',
    line(20, 20, BORDER_PREVIEW_TITLE), line(20, 38, BORDER_PREVIEW_LIMIT),
    line(20, 56, `${border.name} (${border.id})`), line(20, 74, reversal),
    ...(warning ? [line(20, 92, warning)] : []),
    line(50, 118, "Z (m), north up"), line(50, 579, "(0,0) assumed"), line(700, 579, "X (m), east right"), "</g>",
    `<svg x="50" y="126" width="750" height="435" viewBox="0 0 ${width} ${height}">`,
    `<rect width="${width}" height="${height}" fill="#fafafa"/>`,
    `<path d="M ${vertices(ring)} Z" fill="#bbb" fill-rule="evenodd"/>`,
    `<rect width="${width}" height="${height}" fill="none" stroke="#333" stroke-width="2" vector-effect="non-scaling-stroke"/>`,
    ...(hasInset ? [
      `<rect x="50" y="50" width="${decimal(size[0] - 2n * insetWidth)}" height="${decimal(size[1] - 2n * insetWidth)}" fill="none" stroke="#555" stroke-dasharray="6 4" vector-effect="non-scaling-stroke"/>`,
    ] : []),
    `<polygon points="${vertices(outline)}" fill="none" stroke="red" vector-effect="non-scaling-stroke"/>`,
    "</svg>", "</svg>",
  ].join("\n");
  return { svg, reversal };
}

const blobId = (bytes: Buffer) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
export function lobbyDrift(bytes: Buffer | null, reference: string): string {
  if (!bytes) return "WARNING: this Lobby has no COA_BorderBase.c";
  if (blobId(bytes) === reference || blobId(Buffer.from(bytes.toString("latin1").replace(/\r\n/g, "\n"), "latin1")) === reference) {
    return "COA_BorderBase.c: matches 5f93880";
  }
  return "WARNING: COA_BorderBase.c differs from Lobby 5f93880, the version these rules were checked against; results may not match this Lobby.";
}

function field(node: EnfusionNode, key: string): string | undefined {
  const found = node.properties.filter((p) => p.key === key);
  if (found.length > 1 || node.children.some((c) => c.type === key)) throw new Error(`repeated or unsupported ${key}`);
  if (found[0]?.quoted && key !== "m_bReversed") throw new Error(`${key}: expected unquoted numbers`);
  return found[0]?.value as string | undefined;
}

function tuple(text: string | undefined, count: number, key: string): bigint[] {
  const values = text?.split(" ") ?? [];
  if (values.length !== count) throw new Error(`${key}: expected ${count} numbers`);
  try { return values.map(scaled); } catch (e) { throw new Error(`${key}: ${errorText(e)}`); }
}

function nodeLabel(node: EnfusionNode) { return node.id ?? node.type; }
function decodePoints(node: EnfusionNode, parents: EnfusionNode[]): Point[] {
  let x = 0n, z = 0n;
  for (const part of [...parents, node]) {
    try {
      for (const [key, width, identity] of [
        ["angles", 3, 0n], ["angleX", 1, 0n], ["angleY", 1, 0n], ["angleZ", 1, 0n], ["scale", 1, UNIT],
      ] as const) {
        const value = field(part, key);
        if (value !== undefined && tuple(value, width, key).some((v) => v !== identity)) {
          throw new Error(`non-identity ${key} (${value})`);
        }
      }
      const coords = field(part, "coords");
      if (coords !== undefined) {
        const [dx, , dz] = tuple(coords, 3, "coords");
        x += dx; z += dz;
      }
    } catch (e) { throw new Error(`${nodeLabel(part)}: ${errorText(e)}`); }
  }
  const blocks = node.children.filter((c) => c.type === "Points");
  const block = blocks[0];
  if (blocks.length !== 1 || block.append || block.className || block.inheritance || block.values.length ||
      node.properties.some((p) => p.key === "Points") || block.children.length < 3 || block.children.length > MAX_POINTS) {
    throw new Error(`expected one standalone Points block with 3 to ${MAX_POINTS} ShapePoints`);
  }
  return block.children.map((point) => {
    if (point.type !== "ShapePoint" || point.inheritance || point.append || point.group) throw new Error("expected standalone ShapePoint");
    const [dx, , dz] = tuple(field(point, "Position"), 3, "Position");
    return [x + dx, z + dz];
  });
}

function layerNodes(text: string): { nodes: EnfusionNode[]; lines: Map<EnfusionNode, number> } {
  const openings: number[] = [];
  let depth = 0, line = 1;
  for (const [token] of text.matchAll(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\"|\\(?!")|[^"\\\n])*"|[{}\n]|[^\s"{}:]+/g)) {
    if (token === "{") {
      if (++depth > 64) throw new Error(`line ${line}: more than 64 nesting levels`);
      openings.push(line);
    } else if (token === "}") depth--;
    else for (const c of token) if (c === "\n") line++;
  }
  const nodes = parseAll(text);
  const lines = new Map<EnfusionNode, number>();
  const index = (items: EnfusionNode[]) => {
    for (const item of items) {
      if ((item.group || item.type === "") && item.values.length) throw new Error("unexpected value in an entity group");
      lines.set(item, openings[lines.size]);
      index(item.children);
    }
  };
  index(nodes);
  if (lines.size !== openings.length) throw new Error("could not locate layer entities");
  return { nodes, lines };
}

const borderName = /^(?:GameBorder\.et|GameBoundry(?:_\d+)?(?:\.et)?)$/i;
export function checkLayer(bytes: Buffer, layer: string, size?: Point, scan = emptyScan()): Scan {
  try {
    if (bytes.length > MAX_BYTES) throw new Error("layer exceeds 16 MiB");
    const { nodes, lines } = layerNodes(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    const visit = (items: EnfusionNode[], parents: EnfusionNode[], group?: EnfusionNode) => {
      for (const node of items) {
        if (node.group) { visit(node.children, [...parents, node], node); continue; }
        const kind = group?.type ?? node.type;
        const prefab = group?.inheritance ?? node.inheritance;
        const id = `${layer}:${lines.get(node)}`;
        const name = node.id ?? kind;
        if (kind === "COA_GameBorder" || [name, kind, prefab?.split(/[\\/}]/).at(-1)].some((v) => v && borderName.test(v))) {
          try {
            scan.borders.push(checkBorder(id, name, decodePoints(node, parents), size, { prefab, override: field(node, "m_bReversed") }));
          } catch (e) { scan.borders.push({ id, name, status: "refused", error: errorText(e) }); }
        } else if (kind === "COA_PolyZone") scan.notes.push(`${id} ${name}: not a game border (rule 1)`);
        for (const child of node.children) if (child.type === "") visit(child.children, [...parents, node]);
      }
    };
    visit(nodes, []);
  } catch (e) { scan.errors.push(`${layer}: ${errorText(e)}`); }
  return scan;
}

export function relativeBorderPath(path: string, suffix: RegExp): string {
  for (const segment of path.split(/[\\/]/)) validateFilename(segment);
  if (!suffix.test(path)) throw new Error(`Unsupported source path: ${path}`);
  return path.replace(/\\/g, "/");
}

function containedPath(root: string, path: string): string {
  const actual = realpathSync.native(join(root, path));
  const key = process.platform === "win32" ? actual.toLowerCase() : actual;
  if (!isContained(root, key)) throw new Error("path leaves the resolved addon root");
  return actual;
}

function readBounded(file: string): Buffer {
  if (!statSync(file).isFile()) throw new Error("not a regular file");
  const fd = openSync(file, "r");
  try {
    const { size } = fstatSync(fd);
    if (size > MAX_BYTES) throw new Error("layer exceeds 16 MiB");
    const bytes = Buffer.alloc(size + 1);
    let got = 0;
    while (got < bytes.length) {
      const n = readSync(fd, bytes, got, bytes.length - got, null);
      if (!n) break;
      got += n;
    }
    if (got !== size) throw new Error("file changed while reading");
    return bytes.subarray(0, got);
  } finally { closeSync(fd); }
}

function readPacked(copy: Layer, file: string): Buffer | null {
  if ((vfsOf(copy.root)?.fileSize(file) ?? -1) > MAX_BYTES) throw new Error("file exceeds 16 MiB");
  return copy.read(file);
}

export function readLobbyBorder(copy: Layer): Buffer | null {
  if (copy.kind !== "loose") return readPacked(copy, LOBBY_BORDER_FILE);
  try { return readBounded(containedPath(realPathOf(copy.root), LOBBY_BORDER_FILE)); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

export function scanBorderSource(copy: Layer, path: string, world: boolean, size?: Point): Scan {
  const scan = emptyScan();
  const read = (file: string, loose?: string) => {
    try {
      const bytes = loose ? readBounded(loose) : readPacked(copy, file);
      if (!bytes) throw new Error("file not readable");
      checkLayer(bytes, file, size, scan);
    } catch (e) { scan.errors.push(`${file}: ${errorText(e)}`); }
  };
  try {
    const dir = world ? path.slice(0, -4) + "_Layers" : "";
    if (copy.kind === "loose") {
      const root = realPathOf(copy.root);
      const file = containedPath(root, path);
      if (!world) read(path, file);
      else {
        if (!statSync(file).isFile()) throw new Error("world is not a regular file");
        const layers = new Map<string, string>();
        const visit = (folder: string, ancestors: string[]) => {
          try {
            const actual = containedPath(root, folder);
            const key = realPathOf(actual);
            if (ancestors.includes(key) || ancestors.length >= 64) throw new Error("directory cycle or more than 64 nesting levels");
            for (const name of readdirSync(actual).sort()) {
              const rel = `${folder}/${name}`;
              try {
                const entry = lstatSync(join(actual, name));
                if (entry.isDirectory() || entry.isSymbolicLink()) {
                  const target = containedPath(root, rel);
                  if (statSync(target).isDirectory()) { visit(rel, [...ancestors, key]); continue; }
                }
                if (/\.layer$/i.test(name)) layers.set(rel, containedPath(root, rel));
              } catch (e) { scan.errors.push(`${rel}: ${errorText(e)}`); }
            }
          } catch (e) { scan.errors.push(`${folder}: ${errorText(e)}`); }
        };
        visit(dir, []);
        for (const rel of [...layers.keys()].sort()) read(rel, layers.get(rel));
      }
    } else if (!world) read(path);
    else {
      const { files, links } = pakSig(copy.root);
      for (const link of links) scan.errors.push(`${link}: linked pak not scanned`);
      for (const file of files) {
        try { parsePakIndex(file); } catch (e) { scan.errors.push(`${file}: ${errorText(e)}`); }
      }
      if ((vfsOf(copy.root)?.fileSize(path) ?? -1) < 0) throw new Error("world not found");
      if (!copy.exists(dir)) throw new Error(`${dir}: layers folder not found`);
      for (const file of copy.list(dir).filter((p) => /\.layer$/i.test(p)).sort()) read(file);
    }
  } catch (e) { scan.errors.push(`${path}: ${errorText(e)}`); }
  return scan;
}
