import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { actionArg } from "../utils/action-arg.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { rewriteFile } from "../utils/rewrite-file.js";
import { dirname, join, relative, resolve } from "node:path";
import type { Config } from "../config.js";
import { packedVfs } from "../pak/stack.js";
import { PakVirtualFS } from "../pak/vfs.js";
import { gameGuidMap } from "../pak/rdb.js";
import { findGproj, resolveWriteAddon } from "../utils/game-paths.js";
import { defaultAddon, resolveGproj } from "../workbench/cli.js";
import { assertWritable } from "../utils/safe-path.js";
import {
  resolveEffective, buildDelta, mergeNode, mergeOverride, overrideMeta, flatten, describe, lookup, scaleNumber, stripGuid,
  type Edit, type Change, type FlatObject,
} from "../formats/config-override.js";
import { hasComment, parse } from "../formats/enfusion-text.js";
import { userRegex } from "../utils/user-regex.js";
import { guardedTest, regexAll } from "../utils/guarded-regex.js";

export function baseReader(config: Config): (p: string) => string | null {
  const vfs = PakVirtualFS.get(config.gamePath);
  return (p) => (vfs && vfs.exists(p) ? vfs.readTextFile(p) : null);
}

export interface OverrideResult {
  file: string;
  guid: string;
  changes: Change[];
  chain: string[];
}

export function writeOverride(config: Config, addonDir: string, path: string, edits: Edit[], fromCurrent = false): OverrideResult {
  const bare = stripGuid(path).replace(/\\/g, "/");
  const entry = gameGuidMap(config.gamePath).get(bare.toLowerCase());
  if (!entry) throw new Error(`"${bare}" is not a base-game resource (no GUID in resourceDatabase.rdb)`);
  const eff = resolveEffective(baseReader(config), entry.path);
  if (!eff) throw new Error(`Cannot read ${entry.path} from the game .pak files`);
  const file = join(addonDir, ...entry.path.split("/"));
  const existing = existsSync(file) ? readFileSync(file, "utf-8") : null;
  const { delta, changes } = buildDelta(fromCurrent && existing ? mergeNode(eff.root, parse(existing)) : eff.root, edits);
  if (changes.length) {
    const meta = existsSync(file + ".meta") ? readFileSync(file + ".meta", "utf-8") : null;
    const metaGuid = meta?.match(/\{([0-9A-Fa-f]{16})\}/)?.[1];
    if (meta !== null && metaGuid?.toUpperCase() !== entry.guid.toUpperCase()) {
      throw new Error(`${file}.meta has GUID {${metaGuid ?? "none"}}, not the base GUID {${entry.guid}}: it is not an override of ${entry.path}. Nothing written.`);
    }
    assertWritable(config, addonDir, file, file + ".meta");
    if (existing !== null && hasComment(existing)) {
      throw new Error(`${file} contains comments, and rewriting it would delete them. Nothing written. Edit the file by hand instead, or remove the comments and run set again.`);
    }
    mkdirSync(dirname(file), { recursive: true });
    rewriteFile(file, mergeOverride(existing, delta));
    if (meta === null) writeFileSync(file + ".meta", overrideMeta(entry.guid, entry.path), { encoding: "utf-8", flag: "wx" });
  }
  return { file, guid: entry.guid, changes, chain: eff.chain };
}

export function inspectBase(config: Config, path: string): { objects: FlatObject[]; chain: string[]; guid?: string; path: string } {
  const bare = stripGuid(path).replace(/\\/g, "/");
  const entry = gameGuidMap(config.gamePath).get(bare.toLowerCase());
  const eff = resolveEffective(baseReader(config), entry?.path ?? bare);
  if (!eff) throw new Error(`Cannot read ${bare} from the game .pak files`);
  return { objects: flatten(eff.root), chain: eff.chain, guid: entry?.guid, path: entry?.path ?? bare };
}

export function formatChanges(r: OverrideResult, addonDir: string): string[] {
  const rel = relative(addonDir, r.file).replace(/\\/g, "/");
  if (!r.changes.length) return [`- \`${rel}\`: no change (no entry matched, or values already equal)`];
  return [
    `- \`${rel}\` (GUID {${r.guid}}): ${r.changes.length} change(s):`,
    ...r.changes.slice(0, 60).map((c) => `  - ${c.object} · ${c.property}: ${c.from ?? "(default)"} → ${c.to}`),
    ...(r.changes.length > 60 ? [`  - … ${r.changes.length - 60} more`] : []),
  ];
}

const editSchema = z.object({
  id: z.string().optional().describe("Object ID like '{51BC713E81C18CF3}' (from inspect)"),
  where: z.record(z.string()).optional().describe("Match objects whose own or parent properties match these regexes, e.g. {\"m_eRewardID\":\"^ENEMY_KILL$\"} or {\"m_sEntityPrefab\":\"M16\"}"),
  className: z.string().optional().describe("Only objects of this class (e.g. SCR_ArsenalItem)"),
  property: z.string().describe("Property to set, e.g. m_iRewardXP"),
  value: z.string().optional().describe("New value (number, enum name, string)"),
  multiply: z.number().optional().describe("Instead of value: multiply the current number"),
  add: z.number().optional().describe("Instead of value: add to the current number"),
});

export function toEdit(e: z.infer<typeof editSchema>): Edit {
  const where = Object.entries(e.where ?? {}).map(([k, v]) => [k, guardedTest(userRegex(v, "i"))] as const);
  return {
    property: e.property,
    prime: (objects) => {
      for (const [k, test] of where) test.prime(objects.flatMap((o) => { const v = lookup(o, k); return v === undefined ? [] : [stripGuid(v)]; }));
    },
    match: (o) =>
      (!e.id || o.node.id?.toUpperCase() === e.id.toUpperCase()) &&
      (!e.className || (o.node.className ?? o.node.type) === e.className) &&
      where.every(([k, test]) => { const v = lookup(o, k); return v !== undefined && test(stripGuid(v)); }) &&
      (!!e.id || !!e.className || where.length > 0 || !o.node.id),
    value: (cur) =>
      e.value !== undefined ? e.value
      : e.multiply !== undefined ? scaleNumber(cur, e.multiply)
      : e.add !== undefined && cur !== undefined && !Number.isNaN(Number(cur)) ? String(Number(cur) + e.add)
      : null,
  };
}

export function registerConfigOverride(server: McpServer, config: Config): void {
  server.registerTool(
    "config_override",
    {
      description:
        "Default action: inspect. Override any base-game config or prefab (.conf/.et/.layout) from your mod, the same thing Workbench's " +
        "'Override in addon' does, without Workbench. 'inspect' shows the effective objects/values of a base file " +
        "(inheritance resolved, with object IDs); 'set' writes a minimal delta file at the same path with a .meta " +
        "carrying the base GUID (re-running merges with the existing override; an override file with comments is refused, edit it by hand); 'list' shows the overrides a mod has. " +
        "Use it for XP, ranks, supply costs, AI limits, spawn timers, loadouts, faction settings… (see also `economy`).",
      inputSchema: {
        action: actionArg(["inspect", "set", "list"], "inspect"),
        path: z.string().optional().describe("Base resource path, e.g. 'Configs/Campaign/XPRewards.conf' (GUID prefix allowed)"),
        filter: z.string().optional().describe("(inspect) Regex on object label / class / property names+values"),
        maxResults: z.number().int().min(1).max(2000).default(150).describe("(inspect) Max objects listed"),
        edits: z.array(editSchema).optional().describe("(set) Property edits"),
        modName: z.string().optional().describe("(set/list) Addon folder under the project path or ENFUSION_ADDONS_DIR. set needs modName or projectPath; list defaults to the addon opened with wb_launch"),
        projectPath: z.string().optional().describe("(set) Addon root path, for an addon outside the project path. Wins over modName"),
      },
    },
    async ({ action, path, filter, maxResults, edits, modName, projectPath }) => {
      try {
        if (action === "list") {
          const gproj = projectPath ? findGproj(resolve(projectPath)) : resolveGproj(config, modName ?? defaultAddon(config));
          if (!gproj) return { content: [{ type: "text", text: `Addon not found: ${projectPath ?? modName ?? config.defaultMod}. Pass modName or projectPath.` }], isError: true };
          const addonDir = dirname(gproj);
          if (packedVfs(addonDir)) return { content: [{ type: "text", text: `${addonDir} is packed and list reads loose files only. Use asset_search with stack, or resource_resolve action=providers with a path.` }], isError: true };
          const guids = gameGuidMap(config.gamePath);
          const found: string[] = [];
          const walk = (d: string) => {
            for (const f of readdirSync(d)) {
              const p = join(d, f);
              if (statSync(p).isDirectory()) { if (f !== "Scripts") walk(p); continue; }
              if (f.endsWith(".meta")) continue;
              const rel = relative(addonDir, p).replace(/\\/g, "/");
              const base = guids.get(rel.toLowerCase());
              if (base) found.push(`- \`${rel}\` overrides {${base.guid}}${existsSync(p + ".meta") ? "" : " ⚠ no .meta (Workbench will give it a new GUID, so the override will not apply)"}`);
            }
          };
          walk(addonDir);
          return { content: [{ type: "text", text: found.length ? `**Overrides in ${relative(config.projectPath, addonDir)}** (${found.length})\n\n${found.join("\n")}` : "No base-game overrides in this addon." }] };
        }

        if (!path) return { content: [{ type: "text", text: "path is required" }], isError: true };

        if (action === "inspect") {
          const r = inspectBase(config, path);
          const re = filter ? userRegex(filter, "i") : null;
          const rows: string[] = [];
          const shown = r.objects.map((o) => [describe(o), Object.entries(o.props).map(([k, v]) => `${k}=${v}`).join("  ")] as const);
          const hits = re ? regexAll(re, shown.flat()) : [];
          for (const [i, [label, props]] of shown.entries()) {
            if (re && !hits[2 * i] && !hits[2 * i + 1]) continue;
            rows.push(`- ${label}${props ? `\n    ${props}` : ""}`);
            if (rows.length >= maxResults) break;
          }
          return {
            content: [{
              type: "text",
              text: `**${r.path}** ${r.guid ? `{${r.guid}}` : "(not in resource DB)"}\nInheritance: ${r.chain.join(" ← ")}\n` +
                `${r.objects.length} objects${re ? `, ${rows.length} matching` : ""}:\n\n${rows.join("\n")}` +
                (rows.length >= maxResults ? `\n\n… truncated at ${maxResults}; narrow with filter.` : ""),
            }],
          };
        }

        if (!edits?.length) return { content: [{ type: "text", text: "edits are required for set" }], isError: true };
        const target = resolveWriteAddon(config, { projectPath, modName });
        if ("error" in target) return { content: [{ type: "text", text: target.error }], isError: true };
        const addonDir = target.dir;
        const r = writeOverride(config, addonDir, path, edits.map(toEdit), true);
        return {
          content: [{
            type: "text",
            text: [`**Override ${r.changes.length ? "written" : "unchanged"}**`, "", ...formatChanges(r, addonDir), "",
              r.changes.length ? "Rebuild with `mod` action build, then restart the server/game to apply." : "No selector matched or values were already equal: check with action inspect."].join("\n"),
          }],
          ...(r.changes.length ? {} : { isError: true }),
        };
      } catch (e) {
        return { content: [{ type: "text", text: `config_override failed: ${e instanceof Error ? e.message : String(e)}` }], isError: true };
      }
    }
  );
}
