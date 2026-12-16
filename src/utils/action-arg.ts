import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { levenshtein } from "./fuzzy.js";

export function actionArg<const T extends [string, ...string[]]>(values: T): z.ZodEnum<T>;
export function actionArg<const T extends [string, ...string[]]>(values: T, readAction: T[number]): z.ZodDefault<z.ZodEnum<T>>;
export function actionArg<const T extends [string, ...string[]]>(values: T, readAction?: T[number]) {
  const enumArg = z.enum(values, { errorMap: () => ({ message: `action must be one of: ${values.join(", ")}` }) });
  return readAction === undefined ? enumArg : enumArg.default(readAction);
}

const INPUT_ERROR = /^(MCP error -32602: Input validation error: Invalid arguments for tool ([^:\s\u0085]+): )(\[[\s\S]*\])$/;

const WHITESPACE_RUN = /[\s\u0085]+/g;
const LINE_BREAK = /[\n\v\f\r\u0085\u2028\u2029]/;
const pathText = (element: unknown) => (typeof element === "string" ? element : JSON.stringify(element));

export function oneLineInputError(message: string, schemaOf?: (tool: string) => unknown, sent?: unknown): string {
  const m = INPUT_ERROR.exec(message);
  if (!m) return message;
  let issues: unknown;
  try {
    issues = JSON.parse(m[3]);
  } catch {
    return message;
  }
  if (!Array.isArray(issues) || !issues.every((i) => typeof i?.message === "string")) return message;
  const schema = schemaOf?.(m[2]);
  const shape = shapeOf(schema);
  const prefix = m[1].replace(/^MCP error -32602: /, "");
  let unknownSeen = false;
  const fields = new Set<string>();
  const parts = issues.map((i: { message: string; path?: unknown; code?: string; keys?: unknown; unionErrors?: unknown }) => {
    if (Array.isArray(i.path) && typeof i.path[0] === "string") fields.add(i.path[0]);
    if (i.code === "unrecognized_keys" && shape && Array.isArray(i.keys)) {
      const path = Array.isArray(i.path) ? i.path : [];
      const at = path.length ? shapeAt(shape, path) : shape;
      if (at && !path.length) unknownSeen = true;
      if (at) return (path.length ? `${path.map(pathText).join(".")}: ` : "") + unknownKeys(i.keys.map(String), at) + (path.length ? "" : ` A valid call: ${exampleCall(m[2], shape, nearKeys(i.keys.map(String), at).slice(0, 1).filter((k) => !(k in keepable(m[2], shape, sent, []))), schema, sent)}`);
    }
    let text = unionText(i.unionErrors, Array.isArray(i.path) ? i.path.length : 0, shape) ?? i.message;
    const field = Array.isArray(i.path) && shape && Object.hasOwn(shape, String(i.path[0])) ? shape[String(i.path[0])] : undefined;
    if (/^(Invalid|Required)$/.test(text) && field?.description) text = `${text} (${field.description})`;
    try {
      const path = Array.isArray(i.path) ? i.path.map(pathText) : [];
      if (path.length && !i.message.startsWith(path[0])) text = `${path.join(".")}: ${text}`;
    } catch {
    }
    return text.replace(WHITESPACE_RUN, (run) => (LINE_BREAK.test(run) ? " " : run));
  });
  const example = shape && !unknownSeen ? `. A valid call: ${exampleCall(m[2], shape, [...fields].filter((f) => Object.hasOwn(shape, f)), schema, sent)}` : "";
  return prefix + parts.join("; ") + example;
}

function unionText(errors: unknown, depth: number, shape?: Record<string, z.ZodTypeAny>): string | undefined {
  if (!Array.isArray(errors)) return undefined;
  const branches = errors.map((e) => (Array.isArray(e?.issues) ? e.issues : []).filter((i: { message?: unknown }) => typeof i?.message === "string"));
  const meant = branches.filter((b) => b.length && !b.some((i: { code?: string; path?: unknown }) => i.code === "invalid_type" && Array.isArray(i.path) && i.path.length <= depth));
  const said = (meant.length ? meant : branches).flat().map((i) => {
    const path = Array.isArray(i.path) ? i.path : [];
    const at = shape && i.code === "unrecognized_keys" && Array.isArray(i.keys) ? shapeAt(shape, path) : undefined;
    return [...path.slice(depth).map(pathText), at ? unknownKeys(i.keys.map(String), at) : i.message].join(": ");
  });
  return said.length ? [...new Set(said)].join(" or ") : undefined;
}

export function oneLineToolErrors(server: McpServer): void {
  const sdk = server as unknown as {
    createToolError(message: string): unknown;
    validateToolInput(tool: { inputSchema?: unknown }, args: unknown, name: string): Promise<unknown>;
  };
  const create = sdk.createToolError.bind(server);
  const tools = (server as unknown as { _registeredTools: Record<string, { inputSchema?: unknown }> })._registeredTools;
  sdk.createToolError = (message) => create(oneLineInputError(message, (tool) => tools[tool]?.inputSchema));
  const validate = sdk.validateToolInput.bind(server);
  sdk.validateToolInput = async (tool, args, name) => {
    try {
      return await validate(tool, args, name);
    } catch (e) {
      throw e instanceof Error ? new Error(oneLineInputError(e.message, () => tool.inputSchema, args)) : e;
    }
  };
}

function shapeOf(schema: unknown): Record<string, z.ZodTypeAny> | undefined {
  const s = schema as { shape?: unknown; _def?: { schema?: unknown } } | undefined;
  if (s?.shape && typeof s.shape === "object") return s.shape as Record<string, z.ZodTypeAny>;
  return s?._def?.schema ? shapeOf(s._def.schema) : undefined;
}

const SYNONYMS: Record<string, string[]> = { resource: ["path"], file: ["path"], target: ["source"], query: ["name", "path"] };

function nearestKey(key: string, keys: string[]): string | undefined {
  const synonym = Object.hasOwn(SYNONYMS, key) ? SYNONYMS[key].find((k) => keys.includes(k)) : undefined;
  if (synonym) return synonym;
  const lower = key.toLowerCase();
  return [...keys].sort((a, b) => levenshtein(lower, a.toLowerCase()) - levenshtein(lower, b.toLowerCase()))[0];
}

const firstValid = (field: z.ZodTypeAny, samples: unknown[]) => samples.find((v) => field.safeParse(v).success) ?? samples[0];

export function sampleValue(field: z.ZodTypeAny): unknown {
  const def = field._def as { innerType?: z.ZodTypeAny; schema?: z.ZodTypeAny; type?: z.ZodTypeAny; values?: unknown; value?: unknown; options?: z.ZodTypeAny[] };
  if (field instanceof z.ZodDefault) return field._def.defaultValue();
  if (field instanceof z.ZodOptional || field instanceof z.ZodNullable) return sampleValue(def.innerType!);
  if (field instanceof z.ZodEffects) return sampleValue(def.schema!);
  if (field instanceof z.ZodEnum) return (def.values as string[])[0];
  if (field instanceof z.ZodNativeEnum) return Object.values(def.values as object)[0];
  if (field instanceof z.ZodLiteral) return def.value;
  if (field instanceof z.ZodUnion) return sampleValue(def.options![0]);
  if (field instanceof z.ZodLazy) return sampleValue(field.schema);
  if (field instanceof z.ZodNumber) return firstValid(field, [field.minValue ?? Math.min(1, field.maxValue ?? 1), 1]);
  if (field instanceof z.ZodBoolean) return true;
  if (field instanceof z.ZodArray) return [sampleValue(def.type!)];
  if (field instanceof z.ZodRecord) return {};
  if (field instanceof z.ZodObject) return Object.fromEntries(Object.entries(field.shape as Record<string, z.ZodTypeAny>).filter(([, f]) => !f.isOptional()).map(([k, f]) => [k, sampleValue(f)]));
  if (field instanceof z.ZodString) return firstValid(field, ["...", "1", "0000000000000000", "127.0.0.1", "12:00", "1:1", "E"]);
  return "...";
}

const TARGETS = ["addonName", "gprojPath", "modName", "projectPath", "modDir", "addon", "stack"];

export const TARGET_ACTIONS: Record<string, string[]> = {
  wb_prefabs: ["createTemplate", "createChild", "setValue", "listArrayItems", "addArrayItem", "removeArrayItem", "setArray"],
  wb_resources: ["createWorld"],
  economy: ["set"],
  mod: ["build", "compile", "pack", "validate"],
  config_override: ["set", "list"],
};

export const NEEDED: Record<string, string[]> = {
  addon_git_guard: ["gprojPath"], game_read: ["path|reads"], gearscript_inspect: ["gearscript|world"], log_read: ["source|path"],
  wb_handlers: ["gprojPath"], wiki_read: ["title|url"],
  "animation_graph author": ["vehicleName"], "animation_graph inspect": ["path"], "animation_graph setup": ["vehicleName"],
  "layer_edit set": ["modName", "name", "property", "value"], "layer_edit add": ["modName", "text", "file|into"],
  "layer_edit add property": ["modName", "name", "property", "value"], "layer_edit remove": ["modName", "name"], layer_edit: ["modName"],
  pak_search_text: ["query|queries"], wb_prefabs: [], "wb_prefabs locate": ["searchPath"], "wb_prefabs getGuid": ["templatePath|searchPath"],
  audio_inspect: ["path"], "audio_inspect find": ["event"], "audio_inspect node": ["path", "node"], "audio_inspect compare": ["path", "other"],
  config_override: ["path"], "config_override list": [], "config_override set": ["path", "edits", "modName"],
  "gamemode_scaffold create": ["features"], "layer_edit rotate": ["modName", "names", "about", "yaw"], "layout_recipe create": ["recipe", "name"],
  "log_watch wait": ["patterns"], "menu_create create": ["className"], "mission_server start": ["world"],
  "mod build": ["addonName"], "mod pack": ["addonName"], "mod create": ["name"],
  "prefab create": ["name", "prefabType"], "prefab inspect": ["path"], "project read": ["path"], "project write": ["path", "content"],
  resource_resolve: ["path"], "resource_resolve stack": [],
  "wb_component add": ["componentClass"], "wb_component remove": ["componentClass"], "wb_layout_preview show": ["path"],
  "wb_localization insert": ["itemId"], "wb_localization delete": ["itemId"], "wb_localization modify": ["itemId", "property", "value"],
  "wb_prefabs createTemplate": ["entityName", "templatePath", "modName"], "wb_prefabs createChild": ["ancestor", "templatePath", "modName"],
  "wb_prefabs setValue": ["prefabPath", "propertyKey", "value", "modName"], "wb_prefabs getAncestor": ["entityName"],
  "wb_projects open": ["name"], "wb_projects locate": ["name"],
  "wb_script_editor getLine": ["line"], "wb_script_editor setLine": ["line", "text"], "wb_script_editor insertLine": ["line", "text"],
  "wb_script_editor removeLine": ["line"], "wb_script_editor openFile": ["path"],
  "wb_watch start": ["pid"], "wb_watch stop": ["pid"], "wb_watch answer": ["pid"],
};

const ONE_OF: Record<string, string[][]> = {
  game_read: [["path", "reads"], ["reads", "offset"], ["reads", "limit"], ["reads", ...TARGETS]],
  pak_search_text: [["scope", ...TARGETS], ["query", "queries"]],
  "audio_inspect find": [["event", "path"]],
  "layer_edit add": [["text", "name"], ["text", "property"], ["text", "value"], ["file", "into"]],
  "layer_edit add property": [["property", "text"], ["property", "file"], ["property", "into"]],
};

function keepable(tool: string, shape: Record<string, z.ZodTypeAny>, sent: unknown, refused: string[]): Record<string, unknown> {
  if (!sent || typeof sent !== "object" || /^(runtime_|wb_diag_menu|wb_control_action)/.test(tool)) return {};
  const plain = (v: unknown) => ["string", "number", "boolean"].includes(typeof v) && String(v).length <= 260;
  return Object.fromEntries(
    Object.entries(mendNearMisses(shape, sent) as object).filter(([k, v]) => !refused.includes(k) && Object.hasOwn(shape, k) && !/password|grant|token|secret/i.test(k) &&
      (plain(v) || (Array.isArray(v) && v.every(plain))) && shape[k].safeParse(v).success),
  );
}

export function exampleCall(tool: string, shape: Record<string, z.ZodTypeAny>, also: string[] = [], schema?: unknown, sent?: unknown): string {
  const kept = keepable(tool, shape, sent, also);
  const args = (extra: string[], keep: Record<string, unknown>) => {
    let action = shape.action && (keep.action ?? sampleValue(shape.action));
    const acting = TARGET_ACTIONS[tool], noTarget = acting && !acting.includes(String(action));
    if (tool === "layer_edit" && action === "add" && !("text" in keep) && "property" in keep) action = "add property";
    const of = <T>(table: Record<string, T>) => table[`${tool} ${action}`] ?? table[tool];
    const groups = [TARGETS, ...(of(ONE_OF) ?? [])];
    const needed = (of(NEEDED) ?? []).map((n) => {
      const either = n.split("|"), any = TARGETS.includes(either[0]) ? TARGETS : either;
      return any.find((k) => k in keep) ?? any.find((k) => extra.includes(k)) ?? either[0];
    });
    const required = Object.keys(shape).filter((k) => !shape[k].isOptional());
    const chosen: string[] = [];
    for (const k of [...needed, ...required, ...Object.keys(keep), ...extra]) {
      const clash = groups.some((g) => g.includes(k) && chosen.some((c) => c !== k && g.includes(c)));
      if (!clash && !(noTarget && TARGETS.includes(k) && !(tool === "mod" && k === "projectPath")) && !chosen.includes(k) && !(base(shape[k]) instanceof z.ZodNever)) chosen.push(k);
    }
    const example = Object.fromEntries(Object.keys(shape).filter((k) => chosen.includes(k)).map((k) => [k, k in keep ? keep[k] : sampleValue(shape[k])]));
    if (example.apply === true && "expectedSha256" in shape) example.apply = false;
    return example;
  };
  const fits = (v: unknown) => !(schema instanceof z.ZodType) || schema.safeParse(v).success;
  const tries = [args(also, kept), args([], kept), args(also, {}), args([], {})];
  return `${tool} ${JSON.stringify(tries.find(fits) ?? tries[3])}`;
}

const nearKeys = (unknown: string[], shape: Record<string, z.ZodTypeAny>) =>
  unknown.map((k) => nearestKey(k, Object.keys(shape).filter((key) => key !== "cursor" && key !== "full"))).filter((k): k is string => k !== undefined);

function shapeAt(shape: Record<string, z.ZodTypeAny>, path: unknown[]): Record<string, z.ZodTypeAny> | undefined {
  let at: z.ZodTypeAny = z.object(shape);
  const objectOf = (s: z.ZodTypeAny) => {
    const b = base(s);
    return b instanceof z.ZodUnion ? base((b.options as z.ZodTypeAny[]).find((o) => base(o) instanceof z.ZodObject) ?? b) : b;
  };
  for (const step of path) {
    const b = objectOf(at);
    if (b instanceof z.ZodArray) at = b.element;
    else if (b instanceof z.ZodObject && Object.hasOwn(b.shape, String(step))) at = b.shape[String(step)];
    else return undefined;
  }
  const b = objectOf(at);
  return b instanceof z.ZodObject ? (b.shape as Record<string, z.ZodTypeAny>) : undefined;
}

function unknownKeys(unknown: string[], shape: Record<string, z.ZodTypeAny>): string {
  const keys = Object.keys(shape);
  const near = nearKeys(unknown, shape);
  const said = unknown.map((k, n) => `unknown argument ${JSON.stringify(k)}${near[n] ? `, did you mean "${near[n]}"?` : ""}`).join("; ");
  return `${said} Valid arguments: ${keys.join(", ") || "none"}.`;
}

type Schema = z.ZodTypeAny | z.ZodRawShape | undefined;

export function strictSchema(schema: Schema): z.ZodTypeAny | undefined {
  if (schema === undefined) return undefined;
  return strict(schema instanceof z.ZodType ? schema : z.object(schema));
}

const STRICT = new WeakMap<z.ZodTypeAny, z.ZodTypeAny>();

function strict(schema: z.ZodTypeAny): z.ZodTypeAny {
  const known = STRICT.get(schema);
  if (known) return known;
  const def = schema._def;
  let out: z.ZodTypeAny = schema;
  if (schema instanceof z.ZodObject) {
    const shape = Object.fromEntries(Object.entries(schema.shape as Record<string, z.ZodTypeAny>).map(([k, f]) => [k, strict(f)]));
    out = new z.ZodObject({ ...def, shape: () => shape, unknownKeys: def.unknownKeys === "strip" && def.catchall instanceof z.ZodNever ? "strict" : def.unknownKeys } as never);
  } else if (schema instanceof z.ZodEffects) {
    out = new z.ZodEffects({ ...schema._def, schema: strict(schema._def.schema) });
    if ("shape" in schema) Object.assign(out, { shape: (schema as { shape: unknown }).shape });
  } else if (schema instanceof z.ZodOptional) out = new z.ZodOptional({ ...schema._def, innerType: strict(schema._def.innerType) });
  else if (schema instanceof z.ZodNullable) out = new z.ZodNullable({ ...schema._def, innerType: strict(schema._def.innerType) });
  else if (schema instanceof z.ZodDefault) out = new z.ZodDefault({ ...schema._def, innerType: strict(schema._def.innerType) });
  else if (schema instanceof z.ZodArray) out = new z.ZodArray({ ...schema._def, type: strict(schema._def.type) });
  else if (schema instanceof z.ZodRecord) out = new z.ZodRecord({ ...schema._def, valueType: strict(schema._def.valueType) });
  else if (schema instanceof z.ZodUnion) out = new z.ZodUnion({ ...schema._def, options: schema._def.options.map(strict) } as never);
  else if (schema instanceof z.ZodDiscriminatedUnion) out = z.discriminatedUnion(schema.discriminator, schema.options.map(strict) as never).describe(schema.description ?? "");
  else if (schema instanceof z.ZodLazy) out = new z.ZodLazy({ ...schema._def, getter: () => strict(schema.schema) });
  STRICT.set(schema, out);
  return out;
}

function base(field: z.ZodTypeAny): z.ZodTypeAny {
  if (field instanceof z.ZodLazy) return base(field.schema);
  const def = field._def as { innerType?: z.ZodTypeAny; schema?: z.ZodTypeAny };
  return def.innerType ? base(def.innerType) : field instanceof z.ZodEffects && def.schema ? base(def.schema) : field;
}

function singular(field: z.ZodTypeAny, v: unknown): unknown {
  const b = base(field);
  if (!(b instanceof z.ZodEnum) || typeof v !== "string" || b.options.includes(v)) return v;
  return [v.replace(/ies$/, "y"), v.replace(/es$/, ""), v.replace(/s$/, "")].find((s) => b.options.includes(s)) ?? v;
}

export function asList(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  if (typeof v === "string" && /^\s*\[/.test(v)) {
    try {
      return JSON.parse(v) as unknown[];
    } catch {
      return [v];
    }
  }
  return [v];
}

export function mendNearMisses(shape: z.ZodRawShape, args: unknown): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const out: Record<string, unknown> = { ...(args as Record<string, unknown>) };
  for (const [k, v] of Object.entries(out)) {
    const field = k !== "action" && Object.hasOwn(shape, k) ? shape[k] : undefined;
    if (!field || v === undefined) continue;
    const b = base(field);
    const mend = (f: z.ZodTypeAny, e: unknown) => {
      const of = base(f);
      return of instanceof z.ZodObject ? mendNearMisses(of.shape as z.ZodRawShape, e) : singular(f, e);
    };
    if (b instanceof z.ZodArray) out[k] = asList(v).map((e) => mend(b.element, e));
    else out[k] = mend(field, v);
  }
  return out;
}

export function refuseUnknownArgs(server: McpServer): void {
  const register = server.registerTool.bind(server) as (name: string, config: { inputSchema?: Schema }, cb: (...a: unknown[]) => unknown) => unknown;
  (server as { registerTool: unknown }).registerTool = (name: string, config: { inputSchema?: Schema }, cb: (...a: unknown[]) => unknown) => {
    if (config.inputSchema === undefined) return register(name, { ...config, inputSchema: Object.assign(z.preprocess((a) => a ?? {}, z.object({}).strict()), { shape: {} }) }, (_args: unknown, extra: unknown) => cb(extra));
    const schema = strictSchema(config.inputSchema)!;
    if (!(schema instanceof z.ZodObject)) return register(name, { ...config, inputSchema: schema }, cb);
    const shape = schema.shape as z.ZodRawShape;
    const mended = Object.assign(z.preprocess((a) => mendNearMisses(shape, a), schema), { shape });
    return register(name, { ...config, inputSchema: mended }, cb);
  };
}
