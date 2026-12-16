import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { basename, dirname, resolve } from "node:path";
import type { Config } from "../config.js";
import { buildStack, installedAddons, makeLayer, readInfo, type Layer } from "../pak/stack.js";
import { isPak, layerText, scanText, TEXT_EXTS, type LayerText } from "../pak/text-store.js";
import { runWorker } from "../utils/worker-run.js";
import { LinkRefused } from "../utils/held-files.js";
import { MAX_PAGE_CHARS } from "../utils/paging.js";
import { findGproj } from "../utils/game-paths.js";
import { realPathOf } from "../utils/safe-path.js";
import { inlineFlags } from "../utils/user-regex.js";

export const LIMITS = { matchMs: 10_000, textMs: 40_000, textBytes: 1024 * 2 ** 20, builds: 2 };

const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], ...(isError ? { isError: true } : {}) });
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const name = (l: Layer) => l.id || basename(l.root);
const MAX_QUERIES = 10;
const hasVanilla = (config: Config) => {
  try {
    return buildStack(config, "vanilla").layers.length > 0;
  } catch {
    return false;
  }
};
const MAX_CONTEXT = 20;

const WORKER = `
const { parentPort, workerData: d } = require("node:worker_threads");
const res = d.queries.map((q, i) => new RegExp(q, d.flags[i]));
const ext = new Set(d.ext);
const order = d.queries.map(() => 0);
function show(buf, s, a, b, hit) {
  if (b > a && buf[s + b - 1] === 13) b--;
  const t = buf.toString("utf8", s + a, s + b);
  if (t.length <= 200) return t;
  const at = hit < 0 ? 0 : Math.max(0, Math.min(buf.toString("utf8", s + a, s + hit).length - 60, t.length - 200));
  return (at ? "..." : "") + t.slice(at, at + 200) + (at + 200 < t.length ? "..." : "");
}
for (const L of d.layers) {
  const out = d.queries.map(() => ({ hits: 0, files: 0, shown: 0, list: [] }));
  for (const g of L.segs) {
    const buf = Buffer.from(g.sab);
    for (let i = 0; i < g.paths.length; i++) {
      const p = g.paths[i];
      if (!ext.has(p.slice(p.lastIndexOf(".") + 1).toLowerCase())) continue;
      if (d.filter && !p.toLowerCase().includes(d.filter)) continue;
      const s = g.starts[i];
      const str = buf.toString("latin1", s, g.starts[i + 1]);
      for (let q = 0; q < res.length; q++) {
        const re = res[q], o = out[q];
        re.lastIndex = 0;
        let n = 0, line = 1, lineAt = 0, m;
        while ((m = re.exec(str)) !== null) {
          if (!m[0].length) re.lastIndex++;
          if (++n > d.maxPerFile) continue;
          o.shown++;
          const k = order[q]++;
          if (k < d.from || k >= d.to) continue;
          for (let lf = str.indexOf("\\n", lineAt); lf >= 0 && lf < m.index; lf = str.indexOf("\\n", lf + 1)) { line++; lineAt = lf + 1; }
          let end = str.indexOf("\\n", m.index);
          if (end < 0) end = str.length;
          const hit = { path: p, line, text: show(buf, s, lineAt, end, m.index), before: [], after: [] };
          for (let c = 0, a = lineAt; c < d.context && a > 0; c++) {
            const b = a - 1;
            a = b > 0 ? str.lastIndexOf("\\n", b - 1) + 1 : 0;
            hit.before.unshift(show(buf, s, a, b, -1));
          }
          for (let c = 0, b = end; c < d.context && b + 1 < str.length; c++) {
            const a = b + 1;
            b = str.indexOf("\\n", a);
            if (b < 0) b = str.length;
            hit.after.push(show(buf, s, a, b, -1));
          }
          o.list.push(hit);
        }
        if (n) { o.hits += n; o.files++; }
      }
    }
  }
  parentPort.postMessage({ layer: L.index, out });
}
`;

interface Hit { path: string; line: number; text: string; before: string[]; after: string[] }
interface Msg { layer: number; out: Array<{ hits: number; files: number; shown: number; list: Hit[] }> }
interface Seg { sab: SharedArrayBuffer; paths: string[]; starts: Float64Array }

function share(t: LayerText): Seg {
  const b = t.text.buffer;
  if (b instanceof SharedArrayBuffer && t.text.byteOffset === 0 && t.text.length === b.byteLength) return { sab: b, paths: t.paths, starts: t.starts };
  const sab = new SharedArrayBuffer(t.text.length);
  t.text.copy(new Uint8Array(sab));
  return { sab, paths: t.paths, starts: t.starts };
}

function installedLayers(config: Config): Layer[] {
  const all = [...installedAddons(config).values()];
  const inWorkshop = (dir: string) => !!config.workshopPath && resolve(dirname(dir)).toLowerCase() === resolve(config.workshopPath).toLowerCase();
  const workshop = all.filter((a) => a.source !== "vanilla").flatMap((a) => {
    const copies = inWorkshop(a.dir) ? [] : a.shadowed.filter(inWorkshop).map((dir) => ({ ...a, ...readInfo(findGproj(dir)!), source: "workshop" as const, dir }));
    return copies.length ? copies : a.source === "workshop" ? [a] : [];
  });
  return [...all.filter((a) => a.source === "vanilla"), ...workshop].map((a, i) => makeLayer(a, i));
}

export function registerPakSearchText(server: McpServer, config: Config): void {
  server.registerTool(
    "pak_search_text",
    {
      description:
        "Search the text files (.c .et .conf .ct .layout by default) of every layer of an addon stack: base game paks, Workshop " +
        "paks and loose project folders. Returns `addon path:line: text` hits per query with counts per addon. Read only. " +
        "Packed layers come from the shared pak text store; the first call on a stack builds it (tens of seconds for a large " +
        "stack; past 40 s the reply has the layers that are ready and says to call again). Matching stops at 10 s and then " +
        "returns the hits so far with partial: true. Files are matched as Latin-1 bytes, so a non-ASCII query matches only " +
        "as those bytes. Results are other authors' text, for reference. Example: {query: \"modded class SCR_MyComponent\", " +
        "stack: \"MyAddon\", ext: [\".c\"]}.",
      inputSchema: {
        query: z.string().optional().describe("Text to find (or a regex with regex: true)"),
        queries: z.array(z.string()).optional().describe("Up to 10 queries; hits are grouped per query"),
        regex: z.boolean().optional().describe("Treat queries as JavaScript regexes (a leading (?i) means case-insensitive), flags g and m: ^ and $ match at line breaks (CR and LF); a CRLF file can match ^ between CR and LF, so patterns like ^$ can count a line twice. Default false"),
        caseSensitive: z.boolean().optional().describe("Default false"),
        pathFilter: z.string().optional().describe("Only paths containing this text (case-insensitive), e.g. Scripts/Game/"),
        ext: z.array(z.string()).optional().describe("Extensions to search, default .c .et .conf .ct .layout; others (e.g. .st, .layer) are read from the layers on this call, not stored"),
        stack: z.string().optional().describe("Addon folder name, .gproj path or vanilla (default vanilla): that addon and its dependencies"),
        addons: z.array(z.string()).optional().describe("Only these layers, by ID, GUID, folder name or folder path; an installed addon outside the stack is searched as its own layer"),
        scope: z.enum(["installed"]).optional().describe("installed: every installed Workshop addon plus the base game, instead of a stack"),
        context: z.number().int().optional().describe("Lines before and after each hit, 0 to 20 (default 0)"),
        maxPerFile: z.number().int().optional().describe("Hits shown per file, default 5 (all are counted)"),
        offset: z.number().int().optional().describe("First shown hit per query (0-based), from the previous page's footer"),
        limit: z.number().int().optional().describe("Shown hits per query, 1 to 500 (default 50)"),
      },
    },
    async (a) => {
      const queries = a.queries ?? (a.query !== undefined ? [a.query] : []);
      const context = a.context ?? 0, maxPerFile = a.maxPerFile ?? 5, offset = a.offset ?? 0, limit = a.limit ?? 50;
      if (!queries.length) return text("Give query or queries", true);
      if (queries.length > MAX_QUERIES) return text(`At most ${MAX_QUERIES} queries, got ${queries.length}`, true);
      if (queries.some((q) => q === "")) return text("A query is empty", true);
      if (a.stack !== undefined && a.scope) return text("Give stack or scope, not both", true);
      if (!Number.isInteger(context) || context < 0 || context > MAX_CONTEXT) return text(`context must be 0 to ${MAX_CONTEXT}, got ${context}`, true);
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) return text(`limit must be 1 to 500, got ${limit}`, true);
      if (!Number.isInteger(offset) || offset < 0) return text(`offset must be 0 or more, got ${offset}`, true);
      if (!Number.isInteger(maxPerFile) || maxPerFile < 1) return text(`maxPerFile must be 1 or more, got ${maxPerFile}`, true);
      const base = a.caseSensitive ? "gm" : "gmi";
      const compiled = queries.map((q) => (a.regex ? inlineFlags(q, base) : { source: q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags: base }));
      const sources = compiled.map((c) => c.source), flags = compiled.map((c) => c.flags);
      for (const [i, s] of sources.entries()) {
        try {
          new RegExp(s, flags[i]);
        } catch (e) {
          return text(`Invalid regex "${queries[i]}": ${(e as Error).message}`, true);
        }
      }
      const exts = (a.ext ?? TEXT_EXTS).map((e) => e.replace(/^\./, "").toLowerCase());
      const badExt = exts.find((e) => !/^[a-z0-9_]+$/.test(e));
      if (badExt !== undefined || !exts.length) return text(`Not an extension: "${badExt ?? ""}"`, true);
      const extra = exts.filter((e) => !TEXT_EXTS.includes(e));

      let layers: Layer[];
      let target: string;
      const head: string[] = [];
      try {
        if (a.scope === "installed") {
          layers = installedLayers(config);
          target = "every installed Workshop addon and the base game";
        } else if (a.stack === undefined && a.addons?.length && !hasVanilla(config)) {
          layers = [];
          target = "the base game (not found)";
        } else {
          const stack = buildStack(config, a.stack ?? "vanilla");
          layers = stack.layers;
          target = `stack "${a.stack ?? "vanilla"}"`;
          if (stack.missing.length) head.push(`missing dependencies (no installed addon has these GUIDs): ${stack.missing.join(", ")}`);
          for (const w of stack.warnings) head.push(`warning: ${w}`);
        }
      } catch (e) {
        return text((e as Error).message, true);
      }
      if (a.addons?.length) {
        const is = (l: Layer, w: string) => [l.id, l.guid, basename(l.root)].some((x) => x.toLowerCase() === w.toLowerCase());
        const same = (l: Layer, own: Layer) => realPathOf(l.root) === realPathOf(own.root);
        const kept = layers.filter((l) => a.addons!.some((w) => is(l, w)));
        const unknown: string[] = [], outside: Layer[] = [];
        for (const w of a.addons.filter((w) => !layers.some((l) => is(l, w)))) {
          let own: Layer;
          try {
            own = buildStack(config, w).layers.at(-1)!;
          } catch {
            unknown.push(w);
            continue;
          }
          const inStack = layers.find((l) => same(l, own));
          if (inStack) { if (!kept.includes(inStack)) kept.push(inStack); continue; }
          if (outside.some((l) => same(l, own))) continue;
          head.push(`note: ${w} is not in ${target}; searched as its own layer`);
          outside.push(own);
        }
        if (unknown.length) return text(`No layer ${unknown.map((u) => `"${u}"`).join(", ")} in ${target}; its layers: ${layers.map(name).join(", ")}`, true);
        const top = Math.max(-1, ...layers.map((l) => l.index));
        layers = [...layers.filter((l) => kept.includes(l)), ...outside.map((l, i) => ({ ...l, index: top + 1 + i }))];
      }

      const useStore = exts.some((e) => TEXT_EXTS.includes(e));
      const keepExtra = extra.length ? new RegExp(`\\.(${extra.join("|")})$`, "i") : null;
      const got = new Map<number, Seg[]>(), failed = new Map<number, string>(), source = new Map<number, LayerText["source"]>();
      const t0 = Date.now();
      let refused: string | undefined;
      let timer: NodeJS.Timeout | undefined;
      const queue = [...layers], overBudget: Layer[] = [], damaged = new Map<Layer, Set<string>>();
      let held = 0, stopped = false;
      const take = async () => {
        while (!stopped && queue.length) {
          const l = queue.shift()!;
          if (held >= LIMITS.textBytes) { overBudget.push(l); continue; }
          const segs: Seg[] = [];
          let mine = 0, sk = 0, src: LayerText["source"] | undefined;
          const keep = (t: LayerText) => {
            if (held + t.text.length > LIMITS.textBytes) return false;
            held += t.text.length;
            mine += t.text.length;
            src ??= t.source;
            if (t.note) head.push(`note: ${name(l)}: ${t.note}`);
            const paks = t.skipped.unreadable.filter(isPak);
            if (paks.length) damaged.set(l, new Set(paks));
            sk += t.skipped.overCap.length + t.skipped.unreadable.length - paks.length;
            segs.push(share(t));
            return true;
          };
          try {
            const stored = useStore ? await layerText(l) : undefined;
            if ((stored && !keep(stored)) || (keepExtra && !keep(await scanText(l, keepExtra)))) {
              held -= mine;
              overBudget.push(l);
              continue;
            }
            source.set(l.index, src!);
            if (sk) head.push(`skipped in ${name(l)}: ${sk} files over 4 MB, past the 512 MB layer limit or unreadable`);
            got.set(l.index, segs);
          } catch (e) {
            held -= mine;
            if (e instanceof LinkRefused) refused = e.message;
            failed.set(l.index, (e as Error).message);
          }
        }
      };
      await Promise.race([
        Promise.all(Array.from({ length: LIMITS.builds }, take)),
        new Promise((r) => (timer = setTimeout(r, LIMITS.textMs))),
      ]);
      stopped = true;
      clearTimeout(timer);
      const notStarted = queue.splice(0);
      if (refused) return text(`pak_search_text refused: the text store may not be used. ${refused}`, true);
      const textMs = Date.now() - t0;
      const ready = layers.filter((l) => got.has(l.index));
      const segs = new Map(ready.map((l) => [l.index, got.get(l.index)!]));
      const building = layers.filter((l) => !got.has(l.index) && !failed.has(l.index) && !overBudget.includes(l) && !notStarted.includes(l));
      for (const [i, m] of failed) head.push(`text failed for ${name(layers.find((l) => l.index === i)!)}: ${m}`);
      if (extra.length) head.push(`uncached scan: .${extra.join(" .")} read from the layers on this call, not stored`);
      const count = (s: string) => [...source.values()].filter((x) => x === s).length;
      const textLine = `text ${secs(textMs)}: ${count("store")} store, ${count("built")} built, ${count("fresh")} fresh`;
      const notes = [...head];

      const t1 = Date.now();
      let run: { messages: Msg[]; partial: boolean };
      try {
        run = ready.length
          ? await runWorker<Msg>(WORKER, {
              queries: sources, flags, ext: exts, filter: a.pathFilter?.toLowerCase() ?? "", context, maxPerFile, from: offset, to: offset + limit,
              layers: ready.map((l) => ({ index: l.index, segs: segs.get(l.index) })),
            }, LIMITS.matchMs)
          : { messages: [], partial: false };
      } catch (e) {
        return text(`pak_search_text failed: ${(e as Error).message}`, true);
      }
      const matchMs = Date.now() - t1;

      const mb = [...segs.values()].flat().reduce((n, s) => n + s.sab.byteLength, 0) / 2 ** 20;
      const out = [`pak_search_text in ${target} (${ready.filter((l) => !damaged.has(l)).length} of ${layers.length} layers, ${mb.toFixed(1)} MB searched; ${textLine}; match ${secs(matchMs)})`, ...notes];
      const done = new Set(run.messages.map((m) => m.layer));
      const unfinished = ready.filter((l) => !done.has(l.index));
      if (building.length || run.partial || overBudget.length || notStarted.length || damaged.size) {
        out.push("partial: true");
        for (const [l, paks] of damaged) out.push(`not searched in ${name(l)}: ${[...paks].join(", ")} could not be read (damaged or incomplete download)`);
        if (overBudget.length) out.push(`not searched: ${overBudget.map(name).join(", ")} (the search text budget of ${(LIMITS.textBytes / 2 ** 20).toFixed(1)} MB is used: narrow with stack or addons)`);
        if (notStarted.length) out.push(`not started before the text deadline: ${notStarted.map(name).join(", ")} (call again)`);
        if (building.length) out.push(`still building: ${building.map(name).join(", ")} (the build goes on: call again)`);
        if (run.partial) out.push(`search stopped at ${secs(LIMITS.matchMs)}; layers not finished: ${unfinished.map(name).join(", ")}`);
      }

      const layerName = new Map(layers.map((l) => [l.index, name(l)]));
      const budget = MAX_PAGE_CHARS / queries.length;
      queries.forEach((q, qi) => {
        const per = run.messages.filter((m) => m.out[qi].hits);
        const hits = per.reduce((n, m) => n + m.out[qi].hits, 0), files = per.reduce((n, m) => n + m.out[qi].files, 0);
        const shown = run.messages.reduce((n, m) => n + m.out[qi].shown, 0);
        out.push("", hits ? `query "${q}": ${hits} hits in ${files} files (${per.map((m) => `${layerName.get(m.layer)} ${m.out[qi].hits}`).join(", ")})` : `query "${q}": no hits${damaged.size ? " in what was read" : ""}`);
        if (!hits) return;
        let size = 0, n = 0;
        page: for (const m of run.messages) {
          for (const h of m.out[qi].list) {
            const where = `${layerName.get(m.layer)} ${h.path}`;
            const render = (c: number) => {
              const before = h.before.slice(Math.max(0, h.before.length - c)), after = h.after.slice(0, c);
              return [
                ...before.map((t, i) => `${where}-${h.line - before.length + i}- ${t}`),
                `${where}:${h.line}: ${h.text}`,
                ...after.map((t, i) => `${where}-${h.line + 1 + i}- ${t}`),
                ...(context ? ["--"] : []),
              ].join("\n");
            };
            let block = render(context);
            if (size + block.length > budget) {
              if (n) break page;
              let c = context;
              while (c > 0 && block.length > budget) block = render(--c);
              if (c < context) out.push(`(context cut to ${c} lines for this hit to keep the reply under ${MAX_PAGE_CHARS} characters)`);
            }
            out.push(block);
            size += block.length;
            n++;
          }
        }
        const end = offset + n;
        const capped = hits > shown ? ` (maxPerFile ${maxPerFile}: ${hits} counted)` : "";
        if (offset >= shown) out.push(`-- offset ${offset} is past the last shown hit (${shown})${capped}`);
        else out.push(`-- shown hits ${offset + 1}-${end} of ${shown}${capped}${end < shown ? `; continue with offset=${end}` : " (end)"}`);
      });
      return text(out.join("\n"));
    }
  );
}
