import { basename, dirname, isAbsolute, resolve } from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../config.js";
import { resolveAddonTarget, VANILLA_GUID } from "../pak/stack.js";
import { exampleCall, TARGET_ACTIONS } from "./action-arg.js";
import { addonsDirsError, ownRun } from "../workbench/cli.js";
import { findGproj, resolveAddonDir } from "./game-paths.js";
import { isContained, realPathOf } from "./safe-path.js";

export const TARGET_KEYS = ["addonName", "modName", "projectPath", "gprojPath", "modDir", "addon", "stack"] as const;
type Key = (typeof TARGET_KEYS)[number];

const OWN_MEANING = new Set(["project", "script_errors", "workshop_publish"]);

const UNCONFINED = new Set(["game_read", "asset_search", "resource_resolve"]);

const KEPT: Key[] = ["stack", "addon"];

function primaryKey(tool: string, own: Key[]): Key | undefined {
  const order: Key[] = tool === "mod" ? ["gprojPath", "addonName"] : ["projectPath", "gprojPath", "modDir", "stack", "addon", "addonName", "modName"];
  return order.find((k) => own.includes(k));
}

type Resolved = ReturnType<typeof resolveAddonTarget>;
const valueFor = (tool: string, key: Key, hit: Resolved) =>
  key === "gprojPath" || key === "stack" || key === "addon" || tool === "workshop_info" ? hit.gproj : hit.root;

const otherMeaning = (tool: string, key: Key, action: unknown) =>
  (tool === "mod" && key === "projectPath" && action === "create") || (tool === "server_config" && key === "modName");

export function copiesNote(key: string, value: unknown, hit: Resolved): string | undefined {
  if (!hit.shadowed.length) return undefined;
  const loaded = realPathOf(hit.root) === realPathOf(hit.loads);
  return `Target ${key} "${value}" is ${hit.root} (${loaded ? "the copy Workbench loads" : `Workbench loads ${hit.loads} instead`}); ${loaded ? "shadowed" : "other copies"}: ${hit.shadowed.join(", ")}.`;
}

function withNote(content: { type: string; text?: string }[], note: string): { type: string; text?: string }[] {
  const only = content.length === 1 ? content[0].text : undefined;
  if (only?.startsWith("{")) {
    try {
      const json = JSON.stringify({ ...JSON.parse(only), targetNote: note }, null, only.includes("\n") ? 2 : undefined);
      return [{ type: "text", text: json }];
    } catch {
    }
  }
  return [...content, { type: "text", text: note }];
}

export function addonTargetAliases(server: McpServer, config: Config): void {
  type Cb = (args: Record<string, unknown>, extra: unknown) => unknown;
  const register = server.registerTool.bind(server) as (name: string, c: { inputSchema?: unknown }, cb: Cb) => unknown;
  (server as { registerTool: unknown }).registerTool = (name: string, c: { inputSchema?: unknown }, cb: Cb) => {
    const schema = c.inputSchema;
    const shape = schema instanceof z.ZodObject ? (schema.shape as z.ZodRawShape) : schema && !(schema instanceof z.ZodType) ? (schema as z.ZodRawShape) : undefined;
    const own = shape ? TARGET_KEYS.filter((k) => k in shape) : [];
    const primary = primaryKey(name, own);
    if (!shape || !primary || OWN_MEANING.has(name)) return register(name, c, cb);
    const aliases = TARGET_KEYS.filter((k) => k !== "stack" && !own.includes(k));
    const extra = Object.fromEntries(aliases.map((k) => [k, z.string().optional().describe(`Alias of ${primary}`)]));
    const required = !shape[primary].isOptional();
    const fields = { ...extra, ...(required && { [primary]: shape[primary].optional() }) };
    const inputSchema = schema instanceof z.ZodObject ? schema.extend(fields) : { ...shape, ...fields };
    const refuse = (text: string) => ({ content: [{ type: "text" as const, text: (name === "script_check" ? "not confirmed: " : "") + text }], isError: true });
    return register(name, { ...c, inputSchema }, async (args, ctx) => {
      if (config.profile !== undefined && UNCONFINED.has(name)) return cb(args, ctx);
      const isAlias = (k: Key) => aliases.includes(k) || (name === "mod" && k === "projectPath");
      let given = TARGET_KEYS.filter((k) => args[k] !== undefined && !otherMeaning(name, k, args.action));
      if (!given.length) return required ? refuse(`Input validation error: Invalid arguments for tool ${name}: ${primary}: Required (${shape[primary].description}). A valid call: ${exampleCall(name, shape)}`) : cb(args, ctx);
      const { projectPath, modName } = args as { projectPath?: string; modName?: string };
      if (name === "workshop_info" && given.length === 2 && projectPath && modName && !/\.gproj$/i.test(projectPath) && !findGproj(projectPath)) {
        const inside = !isAbsolute(modName) && isContained(resolve(projectPath), resolve(projectPath, modName));
        const child = inside && findGproj(resolveAddonDir(projectPath, modName) ?? "");
        if (!child) return cb(args, ctx);
        args = { ...args, projectPath: dirname(child) };
        delete args.modName;
        given = ["projectPath"];
      }
      const dirs = args.addonsDirs as string[] | undefined;
      const badDirs = dirs && addonsDirsError(dirs);
      if (badDirs) return refuse(badDirs);
      const searched = "addonsDirs" in shape ? ownRun(config, dirs) : config;
      const acting = TARGET_ACTIONS[name];
      if (acting && !acting.includes(String(args.action))) {
        return refuse(`${name} ${args.action} takes no addon target (${given.join(", ")}); only ${acting.join(", ")} do. Leave it out.`);
      }
      const hits = new Map<Key, Resolved>();
      const kept = given.length === 1 && KEPT.includes(given[0]) && !isAlias(given[0]);
      for (const k of given) {
        const value = String(args[k]);
        if (!value.trim()) return refuse(`${k} is empty: name an addon, or leave it out.`);
        try {
          hits.set(k, resolveAddonTarget(searched, value));
        } catch (e) {
          if (config.profile !== undefined) return refuse(`${k}: no such addon.`);
          if (!kept) return refuse(`${k}${isAlias(k) ? ` (alias of ${primary})` : ""}: ${(e as Error).message}`);
        }
      }
      const roots = [...hits].map(([k, h]) => [k, realPathOf(h.root)] as const);
      const other = roots.find(([, r]) => r !== roots[0][1]);
      if (other) return refuse(`${roots[0][0]} and ${other[0]} name different addons${config.profile === undefined ? ` (${roots[0][1]} and ${other[1]})` : ""}. Pass one target.`);
      const projects = [...hits].filter(([, h]) => !h.byFolder);
      const second = projects.find(([, h]) => realPathOf(h.gproj) !== realPathOf(projects[0][1].gproj));
      if (second) return refuse(`${projects[0][0]} and ${second[0]} name different projects in one folder. Pass one target.`);
      const hit = projects[0]?.[1] ?? hits.get(given[0]);
      const gameAlone = name === "audio_inspect" && hit?.guid === VANILLA_GUID && (String(args[given[0]]).toLowerCase() === "vanilla" || hit.kind === "vanilla");
      const first = projects.length && !kept && !gameAlone && valueFor(name, primary, projects[0][1]) === projects[0][1].root ? findGproj(projects[0][1].root) : undefined;
      if (first && realPathOf(first) !== realPathOf(projects[0][1].gproj)) {
        return refuse(`${projects[0][0]}: the folder holds more than one .gproj and ${name} would use ${basename(first)}, not ${basename(projects[0][1].gproj)}. Keep one .gproj in the folder.`);
      }
      const next = { ...args };
      if (hit && !kept) {
        for (const k of given) delete next[k];
        if (gameAlone) next.modName = "vanilla";
        else next[primary] = valueFor(name, primary, hit);
      }
      const reply = (await cb(next, ctx)) as { content?: { type: string; text?: string }[] };
      const note = hit && !gameAlone && config.profile === undefined && copiesNote(given[0], args[given[0]], hit);
      return note && Array.isArray(reply?.content) ? { ...reply, content: withNote(reply.content, note) } : reply;
    });
  };
}
