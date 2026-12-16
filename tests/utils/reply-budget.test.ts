import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { refuseUnknownArgs } from "../../src/utils/action-arg.js";
import { pagingArgs, replyBudget, REPLY_BUDGET, FULL_BUDGET } from "../../src/utils/reply-budget.js";
import { MAX_PAGE_CHARS, pageLines } from "../../src/utils/paging.js";

const lines = (n: number, width = 99) => Array.from({ length: n }, (_, i) => `${String(i).padStart(6, "0")} ${"x".repeat(width - 7)}`).join("\n");
const BIG = lines(1000);
const HUGE = lines(4500);
const ARRAY = Array.from({ length: 800 }, (_, i) => ({ i, path: `Prefabs/Thing_${i}.et`, note: "n".repeat(60) }));
const OBJECT = { summary: "800 hits", query: "x", hits: ARRAY };

let ran = 0;
let client: Client;
beforeAll(async () => {
  const server = new McpServer({ name: "t", version: "0" });
  refuseUnknownArgs(server);
  pagingArgs(server);
  replyBudget(server);
  const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
  server.registerTool("big", { inputSchema: { action: z.enum(["read"]) } }, async () => (ran++, text(BIG)));
  server.registerTool("huge", { inputSchema: {} }, async () => text(HUGE));
  server.registerTool("small", { inputSchema: { n: z.number().optional() } }, async (args) => text(`small ${JSON.stringify(args)}`));
  server.registerTool("refined", { inputSchema: Object.assign(z.object({ a: z.string() }).superRefine(() => undefined), { shape: { a: z.string() } }) }, async () => text("refined"));
  server.registerTool("arr", { inputSchema: {} }, async () => text(JSON.stringify(ARRAY, null, 1)));
  server.registerTool("obj", { inputSchema: {} }, async () => text(JSON.stringify(OBJECT)));
  server.registerTool("blob", { inputSchema: {} }, async () => text(JSON.stringify({ blob: "b".repeat(50_000) })));
  server.registerTool("noschema", {}, async () => text(BIG));
  server.registerTool("longhead", { inputSchema: {} }, async () => text(`${BIG.slice(0, 30_000)}\n\n\`\`\`json\n${JSON.stringify(OBJECT, null, 2)}\n\`\`\`\n\nTail line.`));
  server.registerTool("heavyrest", { inputSchema: {} }, async () => text(JSON.stringify({ meta: "m".repeat(19_700), list: Array.from({ length: 500 }, (_, i) => i) })));
  server.registerTool("bigint", { inputSchema: {} }, async () => text(`[${Array.from({ length: 3000 }, () => "76561198000000001").join(",")}]`));
  server.registerTool("oddnumbers", { inputSchema: {} }, async () => text(`[${Array.from({ length: 2000 }, () => "1e400, 1e-400, 123456789012345.6789").join(",")}]`));
  server.registerTool("longtail", { inputSchema: {} }, async () => text(`head\n\`\`\`json\n${JSON.stringify(ARRAY)}\n\`\`\`\n${"t".repeat(60)}\n`.repeat(1).replace(/\n$/, `\n${lines(100)}`)));
  server.registerTool("deep", { inputSchema: {} }, async () => text(`${"[".repeat(12_000)}76561198000000001${"]".repeat(12_000)}`));
  server.registerTool("game_read", { inputSchema: {} }, async () => text(`**file.json**\n\n${JSON.stringify(ARRAY)}`));
  server.registerTool("prefixed", { inputSchema: {} }, async () => text(`ok (untrusted game data)\n${JSON.stringify(OBJECT, null, 2)}`));
  server.registerTool("fencednote", { inputSchema: {} }, async () => ({ content: [{ type: "text" as const, text: `scan\n\n\`\`\`json\n${JSON.stringify(OBJECT, null, 2)}\n\`\`\`` }, { type: "text" as const, text: "Target note." }] }));
  server.registerTool("number", { inputSchema: {} }, async () => text(`0.${"1".repeat(21_000)}`));
  server.registerTool("mixed", { inputSchema: {} }, async () => ({ content: [{ type: "text" as const, text: `ok\n${JSON.stringify(ARRAY.slice(0, 100))}` }, { type: "text" as const, text: "null" }, { type: "text" as const, text: lines(120) }] }));
  server.registerTool("indented", { inputSchema: {} }, async () => text(`ok\n  [${Array.from({ length: 11_000 }, () => 1).join(",")}]`));
  server.registerTool("bullets", { inputSchema: {} }, async () => text(`Scan\n- a\n- b\n- c\n- d\nok\n[${Array.from({ length: 11_000 }, () => 1).join(",")}]`));
  server.registerTool("jsonstring", { inputSchema: {} }, async () => text(JSON.stringify("q".repeat(21_000))));
  server.registerTool("blocks", { inputSchema: {} }, async () => ({ content: [{ type: "text" as const, text: `A\n${"a".repeat(12_000)}` }, { type: "text" as const, text: `B\n${"b".repeat(12_000)}` }] }));
  server.registerTool("fenced", { inputSchema: {} }, async () => text(`scan: 800 rows\n\n\`\`\`json\n${JSON.stringify(OBJECT, null, 2)}\n\`\`\``));
  server.registerTool("own", { inputSchema: { offset: z.number().optional() } }, async ({ offset }) => {
    const p = pageLines(BIG, offset ?? 0, 400);
    return text(`${p.body}\n${p.footer}`);
  });
  client = new Client({ name: "c", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
});
afterAll(() => client.close());

const call = async (name: string, args?: Record<string, unknown>) => {
  const r = (await client.callTool({ name, arguments: args })) as { content: { type: string; text: string }[]; isError?: boolean };
  return { ...r, all: r.content.map((c) => c.text).join("\n") };
};
const cursorOf = (text: string) => /"cursor":"([^"]+)" added/.exec(text)?.[1];

async function pages(name: string, args: Record<string, unknown> = {}) {
  const out = [await call(name, args)];
  for (let c = cursorOf(out[0].all); c; c = cursorOf(out[out.length - 1].all)) out.push(await call(name, { cursor: c }));
  return out;
}

describe("reply budget", () => {
  it("lists cursor and full in every tool's schema", async () => {
    const { tools } = await client.listTools();
    for (const t of tools) {
      expect(t.inputSchema.properties, t.name).toMatchObject({ cursor: { type: "string" }, full: { type: "boolean" } });
      expect(t.inputSchema.required ?? [], t.name).not.toContain("cursor");
    }
  });

  it("serves page 2 when the original arguments are repeated with the cursor", async () => {
    const first = await call("big", { action: "read" });
    expect(first.all).toMatch(/repeat this call with "cursor":"[0-9a-f]+\.2" added/);
    const second = await call("big", { action: "read", cursor: cursorOf(first.all) });
    expect(second.all).toMatch(/Page 2 of/);
  });

  it("refuses at registration a tool that defines cursor or full itself", () => {
    const server = new McpServer({ name: "t", version: "0" });
    pagingArgs(server);
    expect(() => server.registerTool("own_cursor", { inputSchema: { cursor: z.string() } }, async () => ({ content: [] }))).toThrow(/cursor/);
    expect(() => server.registerTool("own_full", { inputSchema: z.object({ full: z.boolean() }) }, async () => ({ content: [] }))).toThrow(/full/);
  });

  it("leaves a reply within the budget alone and hands the tool neither cursor nor full", async () => {
    expect((await call("small", { n: 1 })).all).toBe('small {"n":1}');
    expect((await call("small", { n: 1, full: true })).all).toBe('small {"n":1}');
    expect((await call("small", { m: 1 })).isError).toBe(true);
  });

  it("pages a long text reply in order, each page within the budget, and runs the tool once", async () => {
    ran = 0;
    const all = await pages("big", { action: "read" });
    expect(all.length).toBeGreaterThan(4);
    for (const p of all) expect(p.all.length).toBeLessThanOrEqual(REPLY_BUDGET);
    expect(all[0].all).toMatch(/^000000 /);
    expect(all[0].all).toMatch(/Page 1 of \d+ of a 99,999-character reply/);
    const body = all.map((p) => p.all.replace(/\n\[Page \d+ of \d+[^\n]*\]$/, "")).join("");
    expect(body).toBe(BIG);
    expect(ran).toBe(1);
  });

  it("full: true returns up to 200,000 characters in one page, and pages beyond that", async () => {
    const one = await call("big", { action: "read", full: true });
    expect(one.all).toBe(BIG);
    const all = await pages("huge", { full: true });
    expect(all.length).toBe(3);
    for (const p of all) expect(p.all.length).toBeLessThanOrEqual(FULL_BUDGET);
  });

  it("keeps a JSON array reply valid JSON on every page", async () => {
    const all = await pages("arr");
    expect(all.length).toBeGreaterThan(1);
    const items = all.flatMap((p) => {
      expect(p.all.length).toBeLessThanOrEqual(REPLY_BUDGET);
      return JSON.parse(p.content[0].text) as unknown[];
    });
    expect(items).toEqual(ARRAY);
  });

  it("keeps a JSON object reply valid JSON, paging its largest list and repeating the other fields", async () => {
    const all = await pages("obj");
    expect(all.length).toBeGreaterThan(1);
    const parsed = all.map((p) => JSON.parse(p.content[0].text) as typeof OBJECT);
    for (const p of parsed) expect(p.summary).toBe("800 hits");
    expect(parsed.flatMap((p) => p.hits)).toEqual(ARRAY);
  });

  it("wraps JSON with no list to page in a JSON object holding the text part", async () => {
    const all = await pages("blob");
    const text = all.map((p) => (JSON.parse(p.content[0].text) as { part: string }).part).join("");
    expect(JSON.parse(text)).toEqual({ blob: "b".repeat(50_000) });
  });

  it("serves a page by cursor without the tool's required arguments, and refuses an unknown cursor", async () => {
    const first = await call("big", { action: "read" });
    const next = await call("big", { cursor: cursorOf(first.all) });
    expect(next.isError).toBeFalsy();
    expect(next.all).toMatch(/Page 2 of/);
    const bad = await call("big", { cursor: "nope.2" });
    expect(bad.isError).toBe(true);
    expect(bad.all).toMatch(/cursor/);
    const other = await call("small", { cursor: cursorOf(first.all) });
    expect(other.isError).toBe(true);
  });

  it("caps a call that sends no arguments field", async () => {
    const r = await call("huge");
    expect(r.all.length).toBeLessThanOrEqual(REPLY_BUDGET);
    expect(cursorOf(r.all)).toBeDefined();
  });

  it("does not echo a long bad cursor", async () => {
    const r = await call("big", { cursor: "z".repeat(100_000) });
    expect(r.isError).toBe(true);
    expect(r.all.length).toBeLessThan(500);
  });

  it("keeps fenced JSON after a summary valid on every page, the summary on the first", async () => {
    const all = await pages("fenced");
    expect(all.length).toBeGreaterThan(1);
    expect(all[0].all).toMatch(/^scan: 800 rows\n/);
    const hits = all.flatMap((p) => {
      expect(p.all.length).toBeLessThanOrEqual(REPLY_BUDGET);
      const m = /```json\n([\s\S]*)\n```/.exec(p.all);
      return (JSON.parse(m![1]) as typeof OBJECT).hits;
    });
    expect(hits).toEqual(ARRAY);
  });

  it("echoes neither a bad cursor nor a bad full value", async () => {
    const secret = "s".repeat(64);
    for (const args of [{ cursor: secret }, { full: secret }]) {
      const r = await call("big", args);
      expect(r.isError).toBe(true);
      expect(r.all).not.toContain("ssssssss");
    }
  });

  it("pages a long summary as text, then fenced JSON that parses, with text after the fence on the last page", async () => {
    const all = await pages("longhead");
    const fencedHits: unknown[] = [];
    for (const p of all) {
      expect(p.all.length).toBeLessThanOrEqual(REPLY_BUDGET);
      const m = /```json\n([\s\S]*)\n```/.exec(p.all);
      if (m) fencedHits.push(...(JSON.parse(m[1]) as typeof OBJECT).hits);
    }
    expect(fencedHits).toEqual(ARRAY);
    expect(all[all.length - 1].all).toContain("Tail line.");
  });

  it("does not repeat a large fixed part on hundreds of pages", async () => {
    const all = await pages("heavyrest");
    expect(all.length).toBeLessThan(5);
  });

  it("never reserializes numbers JSON cannot hold exactly", async () => {
    const all = await pages("bigint");
    const text = all.map((p) => (JSON.parse(p.content[0].text) as { part: string }).part).join("");
    expect(text).toContain("76561198000000001");
    expect(text).not.toContain("76561198000000000");
  });

  it("never reserializes numbers whose JSON text would change", async () => {
    const all = await pages("oddnumbers");
    const text = all.map((p) => (JSON.parse(p.content[0].text) as { part: string }).part).join("");
    expect(text).toContain("1e400, 1e-400, 123456789012345.6789");
  });

  it("pages a long text after fenced JSON on its own pages", async () => {
    const all = await pages("longtail");
    const hits: unknown[] = [];
    for (const p of all) {
      expect(p.all.length).toBeLessThanOrEqual(REPLY_BUDGET);
      expect((p.all.match(/```/g) ?? []).length % 2).toBe(0);
      const m = /```json\n([\s\S]*)\n```/.exec(p.all);
      if (m) hits.push(...(JSON.parse(m[1]) as unknown[]));
    }
    expect(hits).toEqual(ARRAY);
    const outside = all.map((p) => p.all.replace(/\n\[Page \d+ of \d+[^\n]*\]$/, "").replace(/```json\n[\s\S]*\n```/, "")).join("");
    expect(outside).toContain(lines(100));
  });

  it("pages JSON too deep to serialize again as text parts", async () => {
    const all = await pages("deep");
    const text = all.map((p) => (JSON.parse(p.content[0].text) as { part: string }).part).join("");
    expect(text).toBe(`${"[".repeat(12_000)}76561198000000001${"]".repeat(12_000)}`);
  });

  it("pages a JSON file read with game_read as its exact text", async () => {
    const all = await pages("game_read");
    expect(all.length).toBeGreaterThan(1);
    expect(all.map((p) => p.content[0].text).join("")).toBe(`**file.json**\n\n${JSON.stringify(ARRAY)}`);
  });

  it("pages JSON after a status line so each page's JSON parses", async () => {
    const all = await pages("prefixed");
    expect(all.length).toBeGreaterThan(1);
    expect(all[0].all).toMatch(/^ok \(untrusted game data\)\n/);
    const hits = all.flatMap((p) => (JSON.parse(p.content[0].text.replace(/^ok \(untrusted game data\)\n/, "")) as typeof OBJECT).hits);
    expect(hits).toEqual(ARRAY);
  });

  it("pages fenced JSON in one block of several, keeping the other block", async () => {
    const all = await pages("fencednote");
    const hits: unknown[] = [];
    for (const p of all) {
      expect(p.all.length).toBeLessThanOrEqual(REPLY_BUDGET);
      expect((p.all.match(/```/g) ?? []).length % 2).toBe(0);
      const m = /```json\n([\s\S]*)\n```/.exec(p.all);
      if (m) hits.push(...(JSON.parse(m[1]) as typeof OBJECT).hits);
    }
    expect(hits).toEqual(ARRAY);
    expect(all.some((p) => p.content.some((c) => c.text === "Target note."))).toBe(true);
  });

  it("keeps a long JSON number valid on every page", async () => {
    const all = await pages("number");
    const text = all.map((p) => (JSON.parse(p.content[0].text) as { part: string }).part).join("");
    expect(text).toBe(`0.${"1".repeat(21_000)}`);
  });

  it("never appends the navigation line to a block, so a small JSON block stays valid", async () => {
    const all = await pages("mixed");
    const blocks = all.flatMap((p) => p.content.map((c) => c.text));
    expect(blocks).toContain("null");
    const status = blocks.find((b) => b.startsWith("ok\n"))!;
    expect(JSON.parse(status.slice(3))).toEqual(ARRAY.slice(0, 100));
  });

  it("pages indented JSON after a status line by its items", async () => {
    const all = await pages("indented");
    const items = all.flatMap((p) => JSON.parse(p.content[0].text.replace(/^ok\n/, "")) as number[]);
    expect(items).toHaveLength(11_000);
  });

  it("finds JSON after a list of dash lines", async () => {
    const all = await pages("bullets");
    const items = all.flatMap((p) => JSON.parse(p.content[0].text.replace(/^Scan\n(- \w\n)+ok\n/, "")) as number[]);
    expect(items).toHaveLength(11_000);
  });

  it("keeps a top-level JSON string valid on every page", async () => {
    const all = await pages("jsonstring");
    const text = all.map((p) => (JSON.parse(p.content[0].text) as { part: string }).part).join("");
    expect(JSON.parse(text)).toBe("q".repeat(21_000));
  });

  it("keeps separate blocks separate", async () => {
    const all = await pages("blocks");
    expect(all[0].content[0].text).toMatch(/^A\n/);
    expect(all.some((p) => p.content.some((c) => c.text.startsWith("B\n")))).toBe(true);
  });

  it("caps a tool registered without a schema", async () => {
    const all = await pages("noschema");
    expect(all.map((p) => p.all.replace(/\n\[Page \d+ of \d+[^\n]*\]$/, "")).join("")).toBe(BIG);
  });

  it("keeps a tool's own offset paging within one reply", async () => {
    expect(MAX_PAGE_CHARS).toBeLessThan(REPLY_BUDGET);
    const r = await call("own", { offset: 0 });
    expect(r.all.length).toBeLessThanOrEqual(REPLY_BUDGET);
    expect(cursorOf(r.all)).toBeUndefined();
    expect(r.all).toMatch(/continue with offset=\d+$/);
  });
});
