import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { actionArg } from "../utils/action-arg.js";
import { basename } from "node:path";
import { defaultAddon } from "../workbench/cli.js";
import type { Config } from "../config.js";
import { parse, createNode, type EnfusionNode } from "../formats/enfusion-text.js";
import { mergeNode, stripGuid } from "../formats/config-override.js";
import { buildStack, onePathOfGuid, pathOfGuid, refuseCaseTwins, staleNote, type Layer, type Stack } from "../pak/stack.js";
import { scriptOfClass } from "./game-read.js";
import { pageLines } from "../utils/paging.js";
import { nearestInLayers, recoverInLayers, recoveredLine } from "./asset-search.js";

export interface Provider { layer: Layer; guid?: string; role: "defines" | "overrides" | "shadows" }

export function providers(layers: Layer[], path: string): Provider[] {
  const out: Provider[] = [];
  for (const layer of layers) {
    if (layer.read(path) === null) continue;
    const guid = layer.guidOf(path);
    out.push({ layer, guid, role: !out.length ? "defines" : guid && out.some((p) => p.guid === guid) ? "overrides" : "shadows" });
  }
  return out;
}

export interface Effective {
  root: EnfusionNode;
  origins: Map<string, string>;
  chain: string[];
  applied: number;
  warnings: string[];
}

const MAX_DEPTH = 20;

const layerName = (l: Layer) => `${l.id} (${l.kind}${l.kind === "workshop" ? `: ${basename(l.root)}` : ""})`;
const keyOf = (guid: string | undefined, path: string) => (guid ? `{${guid}}` : stripGuid(path).toLowerCase());
const pick = (all: Provider[], guid?: string) => (guid && all.some((p) => p.guid === guid) ? guid : all.at(-1)?.guid);

export function resolve(layers: Layer[], path: string, warnings: string[] = [], seen = new Set<string>(), guid?: string): Effective | null {
  refuseCaseTwins(layers, path);
  const all = providers(layers, path);
  if (!all.length) return null;
  const want = pick(all, guid);
  const provs = want ? all.filter((p) => p.guid === want) : all.slice(-1);
  const shown = want ? `{${want}}` : "the copy without GUID";
  if (guid && guid !== want) warnings.push(`no copy of ${stripGuid(path)} carries GUID {${guid}}; this view shows the last loaded copy, ${shown}`);
  if (!seen.size) {
    for (const v of all.filter((p) => !provs.includes(p))) {
      warnings.push(`${layerName(v.layer)} ships another resource at this path (${v.guid ? `GUID {${v.guid}}` : "no GUID"}); it is not merged into this view, which shows ${shown} (action providers lists every copy)`);
    }
  }
  seen.add(keyOf(want, path));
  const files = provs.map((p) => {
    const label = `${p.layer.id}:${stripGuid(path)}`;
    const text = p.layer.read(path)!.toString("utf-8");
    text.split(/\r?\n/).forEach((l, i) => {
      if (/^\s*#/.test(l)) warnings.push(`${label} line ${i + 1}: '#' comment, Workbench drops this prefab's components`);
    });
    try {
      return { label, node: parse(text) as EnfusionNode | null };
    } catch (e) {
      warnings.push(`${label}: ${(e as Error).message}; file skipped`);
      return { label, node: null };
    }
  });
  const def = files[0].node;
  const origins = new Map<string, string>();
  let root = createNode(def?.type ?? "");
  let chain: string[] = [], applied = 0;
  if (def?.inheritance) {
    const ref = def.inheritance;
    const guid = ref.match(/^\{([0-9A-Fa-f]{16})\}/)?.[1].toUpperCase();
    const hit = guid ? pathOfGuid(layers, guid, stripGuid(ref)) : undefined;
    if (hit?.note) warnings.push(hit.note);
    const parent = hit?.path || stripGuid(ref);
    if (!parent) warnings.push(`${files[0].label}: parent ${ref} is in no layer`);
    else if (seen.has(keyOf(pick(providers(layers, parent), guid), parent)) || seen.size >= MAX_DEPTH) warnings.push(`${files[0].label}: inheritance cycle or deeper than ${MAX_DEPTH} at ${parent}; chain cut`);
    else {
      const eff = resolve(layers, parent, warnings, seen, guid);
      if (!eff) warnings.push(`${files[0].label}: parent ${parent} is in no layer`);
      else {
        ({ root, chain, applied } = eff);
        eff.origins.forEach((v, k) => origins.set(k, v));
      }
    }
  }
  for (const f of files) {
    if (!f.node) continue;
    root = mergeNode(root, f.node, (e) => {
      if (e.kind === "set") origins.set(`${e.path}\t${e.key}`, f.label);
      else warnings.push(`type change: ${e.path} was ${e.from}, is ${e.to} in ${f.label}; properties of the old class may not apply (engine behavior unverified)`);
    });
    applied++;
  }
  if (!files.some((f) => f.node)) throw new Error(`No file of ${stripGuid(path)} parses:\n${warnings.join("\n")}`);
  return { root, origins, chain: [...chain, files[0].label], applied, warnings };
}

export interface FlatProp { key: string; label: string; value: string; origin?: string }

export function flat(root: EnfusionNode, origins: Map<string, string>): FlatProp[] {
  const out: FlatProp[] = [];
  const walk = (n: EnfusionNode, key: string, label: string) => {
    for (const p of n.properties) {
      if (typeof p.value !== "string") continue;
      const k = `${key}\t${p.key}`;
      out.push({ key: k, label: label ? `${label}/${p.key}` : p.key, value: p.value, origin: origins.get(k) });
    }
    if (n.values.length) out.push({ key: `${key}\t[]`, label: label || "(values)", value: `[${n.values.map((v) => JSON.stringify(v)).join(", ")}]`, origin: origins.get(`${key}\t[]`) });
    for (const c of n.children) {
      const name = c.id === undefined ? "" : c.id.startsWith("{") ? c.id : `(${c.id})`;
      walk(c, (key ? `${key}/` : "") + (c.id ?? c.type), (label ? `${label}/` : "") + c.type + name);
    }
  };
  walk(root, "", "");
  return out;
}

export function diffFlat(a: FlatProp[], b: FlatProp[]): string[] {
  const at = (o?: string) => (o ? `  <- ${o}` : "");
  const left = new Map(a.map((p) => [p.key, p])), right = new Map(b.map((p) => [p.key, p]));
  const out: string[] = [];
  for (const p of a) {
    const q = right.get(p.key);
    if (!q) out.push(`- ${p.label} = ${p.value}${at(p.origin)}`);
    else if (q.value !== p.value) out.push(`~ ${q.label}: ${p.value}${at(p.origin)}  ->  ${q.value}${at(q.origin)}`);
  }
  for (const q of b) if (!left.has(q.key)) out.push(`+ ${q.label} = ${q.value}${at(q.origin)}`);
  return out;
}

function cut(stack: Stack, upTo?: string): Layer[] {
  if (!upTo) return stack.layers;
  const u = upTo.toLowerCase();
  const i = stack.layers.findIndex((l) => [l.id, l.guid, basename(l.root)].some((v) => v.toLowerCase() === u));
  if (i < 0) throw new Error(`upTo "${upTo}" is not in this stack; layers: ${stack.layers.map((l) => l.id).join(", ")}`);
  return stack.layers.slice(0, i + 1);
}

export function pathIn(layers: Layer[], path: string, notes: string[], recover: Config | false = false, served: string[] = notes): string {
  if (!recover) return /^\{[0-9A-Fa-f]{16}\}$/.test(path) ? guidPath(layers, path, notes) : stripGuid(path).replace(/\\/g, "/");
  const p = recoveredPath(recover, layers, path, notes, served);
  refuseCaseTwins(layers, p);
  return p;
}

function guidPath(layers: Layer[], path: string, notes: string[]): string {
  const hit = onePathOfGuid(layers, path.slice(1, 17).toUpperCase());
  if (!hit) throw new Error(`GUID ${path} is in no resourceDatabase.rdb of this stack`);
  if (hit.note) notes.push(hit.note);
  return hit.path;
}

function recoveredPath(config: Config, layers: Layer[], path: string, notes: string[], served: string[]): string {
  if (/^\{[0-9A-Fa-f]{16}\}$/.test(path)) return guidPath(layers, path, notes);
  const p = stripGuid(path).replace(/\\/g, "/");
  const guid = /^\{([0-9A-Fa-f]{16})\}/.exec(path)?.[1].toUpperCase();
  const moved = guid ? onePathOfGuid(layers, guid, p) : undefined;
  if (moved && moved.path.toLowerCase() !== p.toLowerCase()) {
    served.push(recoveredLine(path, { path: moved.path, label: "", shadowed: [], why: "the file of that GUID" }));
    if (moved.note) notes.push(moved.note);
    return moved.path;
  }
  const top = [...layers].reverse().find((l) => l.spelling(p));
  const spelled = top?.spelling(p);
  if (spelled) {
    if (spelled !== p) served.push(recoveredLine(path, { path: spelled, label: "", shadowed: [], why: "the same path in another case" }));
    return spelled;
  }
  const named = (name: string) => recoverInLayers(name, layers);
  const r = !/^\w+$/.test(p) ? named(path) : scriptOfClass(config, p, "", named, (f) => {
    const l = [...layers].reverse().find((x) => x.exists(f)), buf = l?.read(f);
    return l && buf ? { path: l.spelling(f) ?? f, text: buf.toString("utf-8") } : null;
  });
  if (r) served.push(recoveredLine(path, { ...r, shadowed: [] }));
  return r?.path ?? p;
}

const guidArg = (arg: string) => /^\{([0-9A-Fa-f]{16})\}/.exec(arg)?.[1].toUpperCase();

function effectiveText(stack: Stack, layers: Layer[], path: string, guid?: string, filter?: string): string {
  const eff = resolve(layers, path, [], new Set(), guid);
  if (!eff) throw new Error(`${path} is in none of ${layers.length} layers; try asset_search${nearestInLayers(path, layers)}`);
  const f = filter?.toLowerCase();
  const props = flat(eff.root, eff.origins).filter((p) => !f || p.label.toLowerCase().includes(f));
  const templated: string[] = [];
  const walk = (n: EnfusionNode, at: string): void => n.children.forEach((c) => {
    const p = at ? `${at}/${c.type}` : c.type;
    if (c.inheritance) templated.push(`${p} : ${c.inheritance}`);
    walk(c, p);
  });
  walk(eff.root, "");
  if (templated.length) eff.warnings.push(`${templated.length} object(s) inherit a template whose values are not merged here: ${templated.slice(0, 5).join(", ")}${templated.length > 5 ? ", ..." : ""}`);
  return [
    `${path}  [${eff.root.type}]`,
    `stack: ${stack.layers.at(-1)!.id} (${layers.length} layers), applied: ${eff.applied} files`,
    `chain: ${eff.chain.map((c, i) => `[${i}] ${c}`).join("  ")}`,
    ...eff.warnings.map((w) => `WARNING ${w}`),
    ...props.map((p) => `${p.label} = ${p.value}${p.origin ? `   <- ${p.origin}` : ""}`),
  ].join("\n");
}

export function registerResourceResolve(server: McpServer, config: Config): void {
  server.registerTool(
    "resource_resolve",
    {
      description:
        "Default action: effective. Offline, read-only view of a prefab or config (.et, .conf, .ct, .layout) across an addon's whole dependency stack: " +
        "base game, Workshop cache and loose projects. effective: merged properties after the inheritance chain and every " +
        "same-path override, each with the addon and file that set it, plus warnings for an {ID} whose class changed, '#' lines " +
        "and parse errors. providers: which addons ship the path (defines, overrides with the same GUID, or shadows with another). " +
        "diff: property changes between two effective views (another path, stack or upTo). stack: the load order and missing " +
        "dependencies. Output is paged: follow 'continue with offset=N'. Load order among sibling dependencies is unverified. " +
        "Values a nested object inherits from its own template (.ct, .conf) are not merged; effective warns about those objects.",
      inputSchema: {
        action: actionArg(["effective", "diff", "providers", "stack"], "effective"),
        path: z.string().optional().describe("Resource path ({GUID} prefix accepted) or a bare {GUID}; not needed for stack"),
        stack: z.string().optional().describe("Addon whose dependencies form the stack: project folder, Workshop folder, GUID, ID, .gproj path or 'vanilla'. Default ENFUSION_DEFAULT_MOD, else vanilla"),
        upTo: z.string().optional().describe("Stop after this layer (ID, GUID or folder), e.g. 'ArmaReforger' for the base game value"),
        filter: z.string().optional().describe("Only properties whose path (class, {ID} or name) contains this"),
        against: z.string().optional().describe("diff: the other path (default: the same path)"),
        againstStack: z.string().optional().describe("diff: the other stack (default: stack)"),
        againstUpTo: z.string().optional().describe("diff: upTo for the other side (default: whole stack)"),
        offset: z.number().int().min(0).optional().describe("First output line (0-based)"),
        limit: z.number().int().min(1).max(2000).optional().describe("Lines per page (default 400)"),
      },
    },
    async ({ action, path, stack: target, upTo, filter, against, againstStack, againstUpTo, offset, limit }) => {
      if (config.profile !== undefined) return {
        content: [{ type: "text", text: "resource_resolve not available in HTTP profile sessions yet: these reads are not confined to the profile's roots; use a stdio session" }],
        isError: true,
      };
      try {
        const stack = buildStack(config, target ?? defaultAddon(config) ?? "vanilla");
        const notes: string[] = [], served: string[] = [];
        let text: string;
        if (action === "stack") {
          text = [
            ...stack.layers.map((l) => `${String(l.index).padStart(3)} ${l.id}  {${l.guid}}  ${l.kind}  ${l.root}`),
            ...stack.missing.map((g) => `MISSING dependency ${g}: not in the projects, the Workshop cache or the base game (not downloaded?)`),
            ...stack.warnings.map((w) => `WARNING ${w}`),
          ].join("\n");
        } else {
          if (!path) return { content: [{ type: "text" as const, text: `action "${action}" needs path.` }], isError: true };
          const layers = cut(stack, upTo);
          const p = pathIn(layers, path, notes, config, served);
          const script = action === "effective" && /\.c$/i.test(p);
          if (action === "providers" || script) {
            const provs = providers(layers, p);
            if (!provs.length) throw new Error(`${p} is in none of ${layers.length} layers; try asset_search${nearestInLayers(p, layers)}`);
            for (const v of provs) { const n = staleNote(v.layer, p); if (n) notes.push(n); }
            const asked = guidArg(path);
            const g = pick(provs, asked);
            if (asked && g !== asked) notes.push(`WARNING no copy of ${p} carries GUID {${asked}}`);
            text = [
              `${p}  GUID ${g ? `{${g}}` : "(none)"}`,
              ...provs.map((v, i) => `${String(i + 1).padStart(3)} ${layerName(v.layer)}  ` +
                (v.role === "defines" ? "defines" : v.role === "overrides" ? "overrides (same GUID)" : `SHADOWS: same path, ${v.guid ? `GUID {${v.guid}}` : "no GUID"} (a new resource, not an override)`) + (v.role !== "shadows" && g && v.guid !== g ? ` ${v.guid ? `{${v.guid}}` : "(no GUID)"}` : "")),
              ...(script ? ["a script has no merged properties; game_read shows its text"] : []),
            ].join("\n");
          } else if (action === "effective") {
            text = effectiveText(stack, layers, p, guidArg(path), filter);
          } else {
            const other = againstStack ? buildStack(config, againstStack) : stack;
            const otherLayers = cut(other, againstUpTo);
            const q = against || guidArg(path) ? pathIn(otherLayers, against ?? path, notes, config, served) : p;
            if ([p, q].some((f) => /\.c$/i.test(f))) throw new Error(`${/\.c$/i.test(p) ? p : q}: a script has no merged properties to diff; game_read shows its text`);
            const a = resolve(layers, p, [], new Set(), guidArg(path)), b = resolve(otherLayers, q, [], new Set(), against ? guidArg(against) : guidArg(path));
            if (!a || !b) throw new Error(`${!a ? p : q} is in none of the layers; try asset_search${!a ? nearestInLayers(p, layers) : nearestInLayers(q, otherLayers)}`);
            const lines = diffFlat(flat(a.root, a.origins), flat(b.root, b.origins)).filter((l) => !filter || l.toLowerCase().includes(filter.toLowerCase()));
            text = [`diff ${p} (${layers.at(-1)!.id}) -> ${q} (${otherLayers.at(-1)!.id})`, ...[...a.warnings, ...b.warnings].map((w) => `WARNING ${w}`), ...(lines.length ? lines : ["(no property differences)"])].join("\n");
          }
        }
        text = [...new Set([...served, ...notes]), text].join("\n");
        const page = pageLines(text, offset ?? 0, limit ?? 400);
        return { content: [{ type: "text" as const, text: `${page.body.replace(/\n?$/, "\n")}-- ${page.footer}` }] };
      } catch (e) {
        return { content: [{ type: "text" as const, text: `resource_resolve: ${e instanceof Error ? e.message : String(e)}` }], isError: true };
      }
    }
  );
}
