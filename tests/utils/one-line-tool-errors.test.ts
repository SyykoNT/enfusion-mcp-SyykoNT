import { describe, it, expect } from "vitest";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { actionArg, oneLineInputError, oneLineToolErrors } from "../../src/utils/action-arg.js";
import { LINE_BREAKS, expectNoLineBreak } from "./no-line-break.js";

const PREFIX = "MCP error -32602: Input validation error: Invalid arguments for tool t: ";
const wrap = (issues: unknown) => PREFIX + JSON.stringify(issues, null, 2);
const OUT = PREFIX.replace("MCP error -32602: ", "");

describe("oneLineInputError", () => {
  it("joins the issue messages with '; ' and prefixes a path unless the message already starts with it", () => {
    const out = oneLineInputError(wrap([
      { message: "action must be one of: a, b", path: ["action"] },
      { message: "Number must be greater than or equal to 1", path: ["lines"] },
      { message: "Required", path: ["a", 0, "b"] },
      { message: "top level", path: [] },
    ]));
    expectNoLineBreak(out);
    expect(out).toBe(OUT + "action must be one of: a, b; lines: Number must be greater than or equal to 1; a.0.b: Required; top level");
  });

  it("turns a newline inside a message into a space", () => {
    const out = oneLineInputError(wrap([{ message: "first\nsecond\r\n  third", path: [] }]));
    expectNoLineBreak(out);
    expect(out).toBe(OUT + "first second third");
  });

  it.each(LINE_BREAKS.map((ch) => [ch.charCodeAt(0).toString(16), ch]))("flattens U+%s in a message and in a path element", (_c, ch) => {
    const out = oneLineInputError(wrap([{ message: `x${ch}y`, path: [] }, { message: "Required", path: ["m", `a${ch}b`] }]));
    expectNoLineBreak(out);
    expect(out).toBe(OUT + "x y; m.a b: Required");
  });

  it("turns a mixed run of line breaks and whitespace into one space", () => {
    const out = oneLineInputError(wrap([{ message: `a \n ${LINE_BREAKS.join(" ")}\t b`, path: [] }]));
    expectNoLineBreak(out);
    expect(out).toBe(OUT + "a b");
  });

  it("returns the prefix alone for an empty issue list, with or without a newline", () => {
    for (const text of [PREFIX + "[]", PREFIX + "[\n]"]) {
      const out = oneLineInputError(text);
      expectNoLineBreak(out);
      expect(out).toBe(OUT);
    }
  });

  it("renders a path element that is not a string as its JSON, and never throws", () => {
    const out = oneLineInputError(PREFIX + '[{"message":"Required","path":[{"toString":null}]}]');
    expectNoLineBreak(out);
    expect(out).toBe(OUT + '{"toString":null}: Required');
    const first = oneLineInputError(wrap([{ message: "[1] is bad", path: [[1]] }, { message: "true is bad", path: [true] }]));
    expectNoLineBreak(first);
    expect(first).toBe(OUT + "[1] is bad; true is bad");
    for (const element of [null, true, [1], {}, 0, "k"]) {
      expect(() => oneLineInputError(wrap([{ message: "m", path: [element, "x"] }]))).not.toThrow();
    }
    const nulls = oneLineInputError(wrap([{ message: "m", path: [null] }, { message: "m", path: [{}] }]));
    expectNoLineBreak(nulls);
    expect(nulls).toBe(OUT + "null: m; {}: m");
  });

  it("keeps whitespace runs without a line break and formats a very long run in linear time", () => {
    const kept = oneLineInputError(wrap([{ message: "a  b\t c", path: [] }]));
    expectNoLineBreak(kept);
    expect(kept).toBe(OUT + "a  b\t c");
    const spaces = " ".repeat(200_000);
    const start = performance.now();
    const out = oneLineInputError(wrap([{ message: "Required", path: ["m", spaces + "x"] }]));
    expect(performance.now() - start).toBeLessThan(1000);
    expectNoLineBreak(out);
    expect(out).toBe(OUT + `m.${spaces}x: Required`);
  });

  it("drops only the prefix of a path that cannot be rendered", () => {
    const bad = `{"message":"Required","path":[${"[".repeat(10_000)}${"]".repeat(10_000)}]}`;
    const one = oneLineInputError(`${PREFIX}[${bad}]`);
    expectNoLineBreak(one);
    expect(one).toBe(OUT + "Required");
    const two = oneLineInputError(`${PREFIX}[${bad},\n{"message":"Expected number","path":["lines"]}]`);
    expectNoLineBreak(two);
    expect(two).toBe(OUT + "Required; lines: Expected number");
  });

  it.each([
    ["unparsable JSON", PREFIX + "[ not json"],
    ["a non-issue array", PREFIX + "[1, 2]"],
    ["a handler error", "line one\nline two"],
    ["a handler error that carries the SDK text after its own", "adapter: " + wrap([{ message: "x", path: [] }])],
    ["an unknown tool", "MCP error -32602: Tool nope not found"],
    ["an output validation error", "MCP error -32602: Output validation error: Invalid structured content for tool t: [\n  {\n    \"message\": \"x\"\n  }\n]"],
  ])("leaves %s unchanged", (_n, text) => {
    expect(oneLineInputError(text)).toBe(text);
  });
});

describe("oneLineToolErrors on a real McpServer", () => {
  async function drive() {
    const server = new McpServer({ name: "t", version: "0" });
    oneLineToolErrors(server);
    server.registerTool("t", { description: "d", inputSchema: { action: actionArg(["a", "b"], "a"), n: z.number().int().min(1).optional() } }, async () => ({ content: [{ type: "text" as const, text: "ran" }] }));
    server.registerTool("rec", { description: "d", inputSchema: { m: z.record(z.number()) } }, async () => ({ content: [{ type: "text" as const, text: "ran" }] }));
    server.registerTool("adapter", { description: "d", inputSchema: {} }, async () => { throw new Error("adapter: " + wrap([{ message: "x", path: [] }])); });
    server.registerTool("boom", { description: "d", inputSchema: {} }, async () => { throw new Error("one\ntwo"); });
    server.registerTool("multi", { description: "d", inputSchema: {} }, async () => ({ content: [{ type: "text" as const, text: "x\ny" }], isError: true }));
    const client = new Client({ name: "c", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    return (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args }) as Promise<{ content: { text: string }[]; isError?: boolean }>;
  }

  it("keeps isError and every issue message of a refused call, on one line", async () => {
    const call = await drive();
    const r = await call("t", { action: "nope", n: 0 });
    expect(r.isError).toBe(true);
    expectNoLineBreak(r.content[0].text);
    expect(r.content[0].text).toBe(OUT + "action must be one of: a, b; n: Number must be greater than or equal to 1. A valid call: t {\"action\":\"a\",\"n\":1}");
    const one = (await call("t", { n: 0 })).content[0].text;
    expectNoLineBreak(one);
    expect(one).toBe(OUT + "n: Number must be greater than or equal to 1. A valid call: t {\"n\":1}");
    const ran = (await call("t", {})).content[0].text;
    expectNoLineBreak(ran);
    expect(ran).toBe("ran");
  });

  it.each(LINE_BREAKS.map((ch) => [ch.charCodeAt(0).toString(16), ch]))("keeps a record key with U+%s on one line", async (_c, ch) => {
    const call = await drive();
    const r = await call("rec", { m: { [`a${ch}b`]: "x" } });
    expect(r.isError).toBe(true);
    expectNoLineBreak(r.content[0].text);
    expect(r.content[0].text).toBe(OUT.replace("tool t", "tool rec") + "m.a b: Expected number, received string. A valid call: rec {\"m\":{}}");
  });

  it("leaves a throwing handler, a multi-line handler error and an unknown tool as they are", async () => {
    const call = await drive();
    expect((await call("boom")).content[0].text).toBe("one\ntwo");
    const adapter = await call("adapter");
    expect(adapter.isError).toBe(true);
    expect(adapter.content[0].text).toBe("adapter: " + wrap([{ message: "x", path: [] }]));
    expect((await call("multi")).content[0].text).toBe("x\ny");
    const unknown = await call("nope");
    expect(unknown.isError).toBe(true);
    expectNoLineBreak(unknown.content[0].text);
    expect(unknown.content[0].text).toBe("MCP error -32602: Tool nope not found");
  });
});
