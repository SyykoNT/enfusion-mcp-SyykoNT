import { randomBytes } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { join } from "node:path";
import { z } from "zod";
import type { Config } from "../config.js";
import { parseAll, type EnfusionNode } from "../formats/enfusion-text.js";
import { vfsOf, type Layer } from "../pak/stack.js";
import { isContained, realPathOf, realSpellingOf, validateProjectPath } from "../utils/safe-path.js";
import { stripGuid } from "../utils/prefab-ancestry.js";
import {
  BORDER_PREVIEW_LIMIT, BORDER_PREVIEW_TITLE, checkBorder, decimal, lobbyRing, MAX_POINTS, relativeBorderPath, scaled, type Point,
} from "./game-border.js";
import { prefabClassifier } from "./mission-prefabs.js";

const MAX_BODY = 64 * 1024;
const IDLE = 60 * 60 * 1000;
const number = z.union([z.string(), z.number()]);
const cornersSchema = z.array(z.tuple([number, number])).max(MAX_POINTS);
const pair = ([x, z]: Point) => [decimal(x), decimal(z)];
const draft = "draft (fewer than 3 corners)";
type KeyPoint = { label: string; position: string[] | null };
const MAX_LAYER = 16 * 1024 * 1024;

function keyPosition(node: EnfusionNode, parent: Point | null): Point | null {
  if (!parent) return null;
  try {
    const read = (key: string, count: number, fallback: bigint[]) => {
      const fields = node.properties.filter((p) => p.key === key);
      if (!fields.length) return fallback;
      const value = fields[0].value;
      if (fields.length !== 1 || typeof value !== "string") throw new Error();
      const values = value.trim().split(/\s+/).map(scaled);
      if (values.length !== count) throw new Error();
      return values;
    };
    if (read("angles", 3, []).some((v) => v !== 0n) ||
        ["angleX", "angleY", "angleZ"].some((k) => read(k, 1, [0n])[0] !== 0n) ||
        read("scale", 1, [scaled(1)])[0] !== scaled(1)) return null;
    const [x, , z] = read("coords", 3, [0n, 0n, 0n]);
    return [parent[0] + x, parent[1] + z];
  } catch { return null; }
}

function readKeyLayer(copy: Layer, path: string): Buffer {
  if (copy.kind !== "loose") {
    const length = vfsOf(copy.root)?.fileSize(path) ?? -1;
    if (length >= 0 && length <= MAX_LAYER) {
      const bytes = copy.read(path);
      if (bytes && bytes.length <= MAX_LAYER) return bytes;
    }
  } else {
    const root = realPathOf(copy.root);
    const file = realSpellingOf(join(copy.root, relativeBorderPath(path, /\.layer$/i)));
    if (!isContained(root, realPathOf(file)) || !statSync(file).isFile()) throw new Error("Key point layer is not a file inside the addon");
    const fd = openSync(file, "r");
    try {
      const { size } = fstatSync(fd);
      if (size <= MAX_LAYER) {
        const bytes = Buffer.alloc(size + 1);
        let got = 0;
        while (got < bytes.length) {
          const n = readSync(fd, bytes, got, bytes.length - got, null);
          if (!n) break;
          got += n;
        }
        if (got === size) return bytes.subarray(0, size);
      }
    } finally { closeSync(fd); }
  }
  throw new Error("Cannot read key points: layer changed, is unavailable or exceeds 16 MiB");
}

export function borderKeyPoints(config: Config, copy: Layer, lobby: Layer | undefined, path: string, world: boolean): KeyPoint[] {
  const copies = (lobby ? [copy, lobby] : [copy]).map((layer, i, layers): Layer => {
    const inside = (path: string) => {
      if (layer.kind !== "loose") return true;
      try {
        return isContained(realPathOf(layer.root), realPathOf(validateProjectPath(layer.root, stripGuid(path))));
      } catch { return false; }
    };
    return Object.assign(Object.create(layer) as Layer, {
      list: (path: string) => inside(path) ? layer.list(path) : [],
      exists: (path: string) => inside(path) && layer.exists(path),
      read: (path: string) => (inside(path) ? layer.read(path) : null) ?? (i === layers.length - 1 ? Buffer.alloc(0) : null),
    });
  });
  const classify = prefabClassifier(config, copies);
  const points: KeyPoint[] = [];
  const visit = (nodes: EnfusionNode[], parent: Point | null, group?: EnfusionNode) => {
    for (const node of nodes) {
      if (points.length === 2000) return;
      const position = keyPosition(node, parent);
      if (node.group) { visit(node.children, position, node); continue; }
      const hit = classify(group?.inheritance ?? node.inheritance, group?.type ?? node.type);
      if (hit && !["gameBorder", "safestart", "forwardDeploy"].includes(hit.kind)) {
        points.push({ label: node.id ?? [hit.side, hit.kind].filter(Boolean).join(" "), position: position ? pair(position) : null });
      }
      for (const child of node.children) if (child.type === "") visit(child.children, position);
    }
  };
  const dir = path.slice(0, -4) + "_Layers";
  if (world && copy.kind === "loose" && !isContained(realPathOf(copy.root), realPathOf(join(copy.root, dir)))) {
    throw new Error("Key point folder leaves the resolved addon root");
  }
  const files = world ? copy.list(dir).filter((f) => /\.layer$/i.test(f)).sort() : [path];
  for (const file of files) {
    if (points.length === 2000) break;
    visit(parseAll(new TextDecoder("utf-8", { fatal: true }).decode(readKeyLayer(copy, file))), [0n, 0n]);
  }
  return points;
}

function state(points: Point[], size: Point, reversed: boolean) {
  const check = points.length >= 3 ? checkBorder("draft", "Draft points", points, size, undefined, reversed) : undefined;
  return {
    status: check?.status ?? draft,
    corners: points.map(pair),
    rules: check?.rules,
    ring: check ? lobbyRing(points, size, reversed).map(pair) : [],
  };
}

export function borderPages() {
  type Snapshot = ReturnType<typeof state> & { lobby: string; drift?: string; mapSize: string[] };
  const sessions = new Map<string, { read: () => Snapshot; close: () => Promise<void> }>();
  return {
    async start(size: Point, points: Point[], keyPoints: KeyPoint[], reversed: boolean, lobby: string, drift?: string) {
      if (sessions.size >= 4) throw new Error("Four border draft sessions are already open; close one first");
      const token = randomBytes(16).toString("hex"), nonce = randomBytes(16).toString("base64");
      const base = `/${token}/`;
      const frame = { mapSize: pair(size), keyPoints, lobby, drift, preview: BORDER_PREVIEW_TITLE, previewLimit: BORDER_PREVIEW_LIMIT };
      let current = state(points, size, reversed);
      let timer: ReturnType<typeof setTimeout> | undefined;
      let host: string;
      const json = (res: ServerResponse, code: number, value: unknown) => {
        res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(value));
      };
      const server = createServer({ requestTimeout: 30_000 }, (req, res) => {
        res.setHeader("Content-Security-Policy", `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`);
        res.setHeader("Referrer-Policy", "no-referrer");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", "no-store");
        const refuse = (code: number, error: string) => json(res, code, { error });
        const url = req.url;
        if (req.headers.host !== host) return refuse(403, "Wrong Host");
        if (url !== base && url !== base + "data" && url !== base + "corners") return refuse(404, "Not found");
        if (req.method !== (url === base + "corners" ? "POST" : "GET")) return refuse(405, "Method not allowed");
        if (req.method === "GET") {
          touch();
          if (url === base + "data") return json(res, 200, { ...frame, ...current });
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          return res.end(page(nonce));
        }
        if (req.headers.origin !== `http://${host}`) return refuse(403, "Wrong or missing Origin");
        if (Number(req.headers["content-length"]) > MAX_BODY) {
          res.setHeader("Connection", "close");
          return refuse(413, "Body exceeds 64 KiB");
        }
        const chunks: Buffer[] = [];
        let length = 0;
        req.on("error", () => {});
        req.on("data", (chunk: Buffer) => {
          if (res.writableEnded) return;
          length += chunk.length;
          if (length > MAX_BODY) {
            chunks.length = 0;
            res.setHeader("Connection", "close");
            refuse(413, "Body exceeds 64 KiB");
          } else chunks.push(chunk);
        });
        req.on("end", () => {
          if (res.writableEnded || !sessions.has(token)) return;
          let input: unknown;
          try { input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
          catch { return refuse(400, "Expected a JSON array of coordinate pairs"); }
          const parsed = cornersSchema.safeParse(input);
          if (!parsed.success) return refuse(400, `Expected at most ${MAX_POINTS} pairs of decimal coordinates`);
          try { current = state(parsed.data.map(([x, z]) => [scaled(x), scaled(z)]), size, reversed); }
          catch (e) { return refuse(400, e instanceof Error ? e.message : "Invalid coordinates"); }
          touch();
          json(res, 200, current);
        });
      });
      function touch() {
        clearTimeout(timer);
        timer = setTimeout(() => { void close(); }, IDLE);
        timer.unref();
      }
      async function close() {
        clearTimeout(timer);
        sessions.delete(token);
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
      }
      const read = () => {
        touch();
        return { ...current, lobby, drift, mapSize: frame.mapSize };
      };
      sessions.set(token, { read, close });
      try {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", () => {
            server.off("error", reject);
            resolve();
          });
        });
      } catch (e) { sessions.delete(token); throw e; }
      const address = server.address();
      if (!address || typeof address === "string" || address.address !== "127.0.0.1") {
        await close();
        throw new Error("Border draft listener is not on loopback");
      }
      host = `${address.address}:${address.port}`;
      server.unref();
      return { ...read(), session: token, url: `http://${host}${base}` };
    },
    async session(token: string, close: boolean) {
      const session = sessions.get(token);
      if (!session) throw new Error("Border draft session not found");
      const current = session.read();
      if (close) await session.close();
      return { ...current, closed: close };
    },
  };
}

const page = (nonce: string) => `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Game border draft</title>
<style nonce="${nonce}">
body { font: 1rem system-ui, sans-serif; margin: 1rem auto; padding: 0 1rem; max-width: 64rem; color: #18272c }
svg { display: block; width: 100%; height: auto; max-height: 65vh; touch-action: none; user-select: none }
#frame { fill: #edf3f4; stroke: #41575f }
#inset { fill: none; stroke: #41575f; stroke-dasharray: 7 5; pointer-events: none }
#frame, #inset, #outline, circle { vector-effect: non-scaling-stroke }
#outline { fill: none; stroke: #ad2828; stroke-width: 2; pointer-events: none }
#shade { fill: #54636d; fill-opacity: .48; fill-rule: evenodd; pointer-events: none }
#keys { stroke: #095264; pointer-events: none }
#handles circle { fill: white; stroke: #ad2828; stroke-width: 2; cursor: grab }
#handles .selected { fill: #ad2828 }
#error { color: #921a1a }
</style>
<h1>Game border draft</h1>
<p>Frame only. No terrain picture. Nothing is saved to the mission.</p>
<p id="lobby"></p><p id="previewLabel"></p><p id="previewLimit"></p>
<label><input id="preview" type="checkbox"> Show shading preview</label>
<p>Click the frame to add a corner. Drag to move it. Select a corner and press Delete to remove it.</p>
<p id="north"></p>
<svg id="map" aria-label="Map frame, north up">
  <rect id="frame"/><path id="shade"/><rect id="inset"/><g id="keys"/>
  <path id="outline"/><g id="handles"/>
</svg>
<p id="east"></p>
<p id="status" role="status">Loading draft...</p><p id="error" role="alert"></p>
<ul id="rules"></ul>
<details open><summary>Key points</summary><ul id="keyList"></ul></details>
<script nonce="${nonce}">
const el = id => document.getElementById(id);
const map = el("map"), handles = el("handles");
let data, width, height, selected = -1, drag, busy = false;
function attrs(node, fields) {
  for (const [key, value] of Object.entries(fields)) node.setAttribute(key, value);
  return node;
}
const svg = (tag, fields) => attrs(document.createElementNS("http://www.w3.org/2000/svg", tag), fields);
function line(list, value) {
  const item = document.createElement("li");
  item.textContent = value;
  list.append(item);
}
const path = (points, close) => points.length ? "M" + points.map(([x,z]) => x + " " + (height - Number(z))).join(" L") + (close ? " Z" : "") : "";
function paint(corners = data.corners) {
  el("shade").setAttribute("d", el("preview").checked ? path(data.ring, true) : "");
  el("outline").setAttribute("d", path(corners, corners.length >= 3));
  const radius = 5 / map.getScreenCTM().a;
  handles.replaceChildren(...corners.map(([x,z], i) => svg("circle", {
    cx: x, cy: height - Number(z), r: radius, "data-index": i, tabindex: 0,
    "aria-label": "Corner " + (i + 1) + ": " + x + ", " + z, class: selected === i ? "selected" : ""
  })));
}
function show() {
  paint();
  el("status").textContent = data.status;
  el("rules").replaceChildren();
  for (const r of data.rules ?? []) line(el("rules"), "R" + r.rule + " " + r.status + ": " + r.detail);
}
async function save(corners) {
  busy = true;
  el("error").textContent = "";
  try {
    const res = await fetch("corners", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(corners) });
    const reply = await res.json();
    if (!res.ok) throw new Error(reply.error);
    Object.assign(data, reply, { rules: reply.rules });
  } catch (e) {
    el("error").textContent = "Update not accepted: " + e.message;
    el("status").textContent = "Update not accepted";
    el("rules").replaceChildren();
    paint();
    return;
  } finally { busy = false; }
  show();
}
const world = e => {
  const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(map.getScreenCTM().inverse());
  const coordinate = (v, max) => Math.min(max, Math.max(0, v)).toFixed(9);
  return [coordinate(p.x, width), coordinate(height - p.y, height)];
};
map.addEventListener("pointerdown", e => {
  if (!data || busy || drag || e.button !== 0) return;
  const i = e.target.dataset.index;
  if (i === undefined) {
    if (e.target !== el("frame")) return;
    selected = data.corners.length;
    void save([...data.corners, world(e)]);
  } else {
    selected = Number(i);
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, corners: [...data.corners] };
    map.setPointerCapture(e.pointerId);
    paint();
  }
});
map.addEventListener("pointermove", e => {
  if (drag?.id !== e.pointerId) return;
  drag.corners[selected] = world(e);
  paint(drag.corners);
});
map.addEventListener("pointerup", e => {
  if (drag?.id !== e.pointerId) return;
  const moved = e.clientX !== drag.x || e.clientY !== drag.y;
  drag = undefined;
  if (moved) void save(data.corners.map((p, i) => i === selected ? world(e) : p));
  else paint();
});
map.addEventListener("lostpointercapture", () => { if (drag) { drag = undefined; paint(); } });
document.addEventListener("keydown", e => {
  if (!data || busy || drag || e.key !== "Delete") return;
  const i = document.activeElement?.dataset.index;
  const index = i === undefined ? selected : Number(i);
  if (index < 0 || index >= data.corners.length) return;
  selected = -1;
  void save(data.corners.filter((_, j) => j !== index));
});
el("preview").addEventListener("change", () => { if (data) paint(); });
window.addEventListener("resize", () => { if (data) paint(drag?.corners); });
fetch("data").then(res => {
  if (!res.ok) throw new Error("Draft unavailable");
  return res.json();
}).then(value => {
  data = value;
  [width, height] = data.mapSize.map(Number);
  attrs(map, { viewBox: "0 0 " + width + " " + height, width, height });
  attrs(el("frame"), { width, height });
  if (width > 100 && height > 100) attrs(el("inset"), { x: 50, y: 50, width: width - 100, height: height - 100 });
  el("north").textContent = "Z north: " + height + " m (up)";
  el("east").textContent = "Origin (0, 0) assumed. X east: " + width + " m (right). Dashed line: 50 m inset where it fits.";
  el("lobby").textContent = [data.lobby, data.drift].filter(Boolean).join(" ");
  el("previewLabel").textContent = data.preview;
  el("previewLimit").textContent = data.previewLimit;
  for (const key of data.keyPoints) {
    line(el("keyList"), key.label + (key.position ? ": " + key.position.join(", ") : ": position unknown"));
    if (key.position) {
      const [x,z] = key.position.map(Number);
      const k = 4 / map.getScreenCTM().a;
      el("keys").append(svg("path", { d: "M" + (x-k) + " " + (height-z-k) + " l" + (2*k) + " " + (2*k)
        + " M" + (x-k) + " " + (height-z+k) + " l" + (2*k) + " " + (-2*k), "vector-effect": "non-scaling-stroke" }));
    }
  }
  show();
}).catch(() => { el("status").textContent = "Draft unavailable"; });
</script>
</html>`;
