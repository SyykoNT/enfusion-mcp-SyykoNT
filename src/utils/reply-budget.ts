import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { takePart } from "./paging.js";

export const REPLY_BUDGET = 20_000;
export const FULL_BUDGET = 200_000;
const NAV_ROOM = 300;
const KEPT = 32;

type Content = { type: string; text?: string; [k: string]: unknown };
type Result = { content?: Content[]; [k: string]: unknown };

const fmt = (n: number) => n.toLocaleString("en-US");

function textParts(text: string, limit: number): string[] {
  const parts: string[] = [];
  for (let at = 0; at < text.length; ) {
    const p = takePart(text, at, limit);
    parts.push(p.body);
    at = p.end;
  }
  return parts;
}

function groups(items: unknown[], limit: number, indent: string, depth: number): unknown[][] | undefined {
  const out: unknown[][] = [[]];
  let size = 2;
  for (const item of items) {
    const json = JSON.stringify(item, null, indent) ?? "null";
    const len = json.length + (json.split("\n").length * depth + 1) * indent.length + 2;
    if (len + 2 > limit) return undefined;
    if (size + len > limit && out[out.length - 1].length) out.push([]), (size = 2);
    out[out.length - 1].push(item);
    size += len;
  }
  return out;
}

function roundTrips(text: string, value: unknown): boolean {
  try {
    return (text.match(/"(?:[^"\\]|\\.)*"|[^"\s]+/g) ?? []).join("") === JSON.stringify(value);
  } catch {
    return false;
  }
}

function jsonParts(text: string, value: unknown, limit: number): string[] {
  const indent = /^[[{]\r?\n([ \t]+)/.exec(text)?.[1] ?? "";
  const fits = (parts: string[]) => parts.every((p) => p.length <= limit);
  const exact = roundTrips(text, value);
  if (exact && Array.isArray(value)) {
    const g = groups(value, limit, indent, 1)?.map((x) => JSON.stringify(x, null, indent));
    if (g && fits(g)) return g;
  } else if (exact && value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const key = Object.keys(obj).filter((k) => Array.isArray(obj[k])).sort((a, b) => JSON.stringify(obj[b]).length - JSON.stringify(obj[a]).length)[0];
    const rest = key === undefined ? limit : JSON.stringify({ ...obj, [key]: [] }, null, indent).length;
    if (key !== undefined && rest <= limit / 4) {
      const g = groups(obj[key] as unknown[], limit - rest, indent, 2)?.map((x) => JSON.stringify({ ...obj, [key]: x }, null, indent));
      if (g && fits(g)) return g;
    }
  }
  const parts: string[] = [];
  for (let at = 0; at < text.length; ) {
    let n = limit - 20;
    while (JSON.stringify({ part: text.slice(at, at + n) }).length > limit) n = Math.floor(n * 0.8);
    parts.push(JSON.stringify({ part: text.slice(at, at + n) }));
    at += n;
  }
  return parts;
}

const parseJson = (text: string): { value: unknown } | undefined => {
  if (!/^\s*[[{"\d-]/.test(text)) return undefined;
  try {
    return { value: JSON.parse(text) };
  } catch {
    return undefined;
  }
};

type Piece = { text: string; structured: boolean };

function fencedParts(text: string, limit: number): string[] | undefined {
  const m = /^([\s\S]*?)```json\r?\n([\s\S]*?)\r?\n```([\s\S]*)$/.exec(text);
  const json = m && parseJson(m[2]);
  if (!json) return undefined;
  const [, head, body, tail] = m!;
  const lead = head.length > limit / 4 ? textParts(head, limit) : [];
  const trail = tail.length > limit / 4 ? textParts(tail, limit) : [];
  const parts = jsonParts(body, json.value, limit - (lead.length ? 0 : head.length) - (trail.length ? 0 : tail.length) - 12);
  return [
    ...lead,
    ...parts.map((p, i) => `${i || lead.length ? "" : head}\`\`\`json\n${p}\n\`\`\`${i === parts.length - 1 && !trail.length ? tail : ""}`),
    ...trail,
  ];
}

function prefixedParts(text: string, limit: number): string[] | undefined {
  for (const m of text.matchAll(/\n(?=[ \t]*[[{"\d-])/g)) {
    const at = m.index + 1;
    if (at > limit / 4) return undefined;
    const json = parseJson(text.slice(at));
    if (json) return jsonParts(text.slice(at), json.value, limit - at).map((p, i) => (i ? p : text.slice(0, at) + p));
  }
  return undefined;
}

function pieces(text: string, limit: number, plain: boolean): Piece[] {
  if (text.length <= limit) return [{ text, structured: false }];
  if (plain) return textParts(text, limit).map((t) => ({ text: t, structured: false }));
  const whole = parseJson(text);
  if (whole) return jsonParts(text, whole.value, limit).map((t) => ({ text: t, structured: true }));
  const fenced = fencedParts(text, limit);
  if (fenced) return fenced.map((t) => ({ text: t, structured: true }));
  const prefixed = prefixedParts(text, limit);
  if (prefixed) return prefixed.map((t) => ({ text: t, structured: true }));
  return textParts(text, limit).map((t) => ({ text: t, structured: false }));
}

export function pageReply(result: Result, budget: number, id: string, plain = false): Result[] | undefined {
  const content = result.content ?? [];
  const texts = content.filter((c) => c.type === "text" && typeof c.text === "string");
  const total = texts.reduce((n, c) => n + c.text!.length, 0);
  if (total <= budget) return undefined;
  const limit = budget - NAV_ROOM;
  const pages: Piece[][] = [[]];
  let size = 0;
  for (const piece of texts.flatMap((c) => pieces(c.text!, limit, plain))) {
    if (size + piece.text.length > limit && pages[pages.length - 1].length) pages.push([]), (size = 0);
    pages[pages.length - 1].push(piece);
    size += piece.text.length;
  }
  const structured = pages.some((page) => page.some((p) => p.structured));
  const others = content.filter((c) => !texts.includes(c));
  return pages.map((page, i) => {
    const next = i + 1 < pages.length ? `Next page: repeat this call with "cursor":"${id}.${i + 2}" added` : "Last page";
    const more = budget < FULL_BUDGET ? "; full: true on the first call gives up to 200,000 characters a page" : "";
    const nav = `[Page ${i + 1} of ${pages.length} of a ${fmt(total)}-character reply${structured ? " (JSON parts parse)" : ""}. ${next}${more}.]`;
    const body = page.map((p) => ({ type: "text", text: p.text }));
    const blocks: Content[] = [...body, { type: "text", text: nav }];
    return i === 0 ? { ...result, content: [...blocks, ...others] } : { content: blocks, ...(result.isError ? { isError: true } : {}) };
  });
}

const PAGING = { cursor: z.string().optional(), full: z.boolean().optional() };

function withPaging(name: string, schema: unknown): unknown {
  if (schema === undefined) return Object.assign(z.preprocess((a) => a ?? {}, z.object(PAGING)), { shape: PAGING });
  const effects = schema instanceof z.ZodEffects && schema._def.schema instanceof z.ZodObject ? (schema as z.ZodEffects<z.AnyZodObject>) : undefined;
  const shape = schema instanceof z.ZodObject ? schema.shape : effects ? effects._def.schema.shape : schema instanceof z.ZodType ? undefined : (schema as z.ZodRawShape);
  for (const key of Object.keys(PAGING)) if (shape && Object.hasOwn(shape, key)) throw new Error(`Tool ${name} defines ${key}, an argument the shared reply paging takes`);
  if (schema instanceof z.ZodObject) return schema.extend(PAGING);
  if (effects) return Object.assign(new z.ZodEffects({ ...effects._def, schema: effects._def.schema.extend(PAGING) }), { shape: { ...shape, ...PAGING } });
  return schema instanceof z.ZodType ? schema : { ...shape, ...PAGING };
}

export function pagingArgs(server: McpServer): void {
  type Cb = (...a: unknown[]) => unknown;
  const register = server.registerTool.bind(server) as (name: string, config: { inputSchema?: unknown }, cb: Cb) => unknown;
  (server as { registerTool: unknown }).registerTool = (name: string, config: { inputSchema?: unknown }, cb: Cb) =>
    register(name, { ...config, inputSchema: withPaging(name, config.inputSchema) }, config.inputSchema === undefined ? (_args: unknown, extra: unknown) => cb(extra) : cb);
}

export function replyBudget(server: McpServer): void {
  const inner = server.server;
  const tools = (server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools;
  const kept = new Map<string, { tool: string; pages: Result[] }>();
  const error = (text: string) => ({ content: [{ type: "text", text }], isError: true });
  const set = inner.setRequestHandler.bind(inner) as (schema: unknown, handler: (...a: any[]) => unknown) => void;
  inner.setRequestHandler = ((schema: unknown, handler: (...a: any[]) => unknown) =>
    set(schema, schema !== CallToolRequestSchema ? handler : async (request: { params: { name: string; arguments?: Record<string, unknown> } }, extra: unknown) => {
      const { name, arguments: args = {} } = request.params;
      if (!Object.hasOwn(tools, name) || !args || typeof args !== "object") return handler(request, extra);
      const { cursor, full, ...rest } = args;
      if (cursor !== undefined) {
        const m = typeof cursor === "string" ? /^([0-9a-f]+)\.(\d+)$/.exec(cursor) : null;
        const entry = m ? kept.get(m[1]) : undefined;
        const page = entry?.tool === name ? entry.pages[Number(m![2]) - 1] : undefined;
        return page ?? error(`That cursor is not a page of an earlier ${name} reply of this session (the last ${KEPT} paged replies are kept); repeat the call without cursor.`);
      }
      if (full !== undefined && typeof full !== "boolean") return error("full must be true or false.");
      const result = (await handler({ ...request, params: { ...request.params, arguments: rest } }, extra)) as Result;
      const id = randomBytes(4).toString("hex");
      const pages = pageReply(result, full ? FULL_BUDGET : REPLY_BUDGET, id, name === "game_read");
      if (!pages) return result;
      kept.set(id, { tool: name, pages });
      if (kept.size > KEPT) kept.delete(kept.keys().next().value!);
      return pages[0];
    })) as typeof inner.setRequestHandler;
}
