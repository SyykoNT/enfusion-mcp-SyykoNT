import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "../../src/config.js";
import { SESSION_IDLE_MS, startHttpServer } from "../../src/http/server.js";
import { registerTools } from "../../src/server.js";
import { registerRuntimeTools, type RuntimeDeps } from "../../src/tools/runtime.js";
import { WorkbenchClient, WorkbenchError, type WorkbenchCallOptions } from "../../src/workbench/client.js";
import * as watchdog from "../../src/watchdog/wb-watch.js";
import { ownCreated, pidInstanceFile, writeInstance } from "../../src/utils/instances.js";
import { send, tempDir } from "../http/helpers.js";
import { digest, digestFile, ENTRY, fixture, list, redact, snapshot, type Fixture } from "../workbench/runtime-fixture.js";
import { probe as preflightProbe } from "../../src/workbench/launch-preflight.js";

const home = vi.hoisted(() => ({ dir: "" }));
vi.mock("node:os", async (orig) => {
  const actual = await orig<typeof import("node:os")>();
  const { mkdtempSync } = await vi.importActual<typeof import("node:fs")>("node:fs");
  home.dir ||= mkdtempSync(`${actual.tmpdir()}/emcp-runtime-home-`);
  return { ...actual, homedir: () => home.dir, freemem: () => 16 * 2 ** 30 };
});

const tokens: string[] = [];
const output: string[] = [];

beforeAll(() => {
  process.env.ENFUSION_MCP_DEBUG = "1";
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void output.push(args.map((a) => JSON.stringify(a)).join(" ")));
});
afterAll(() => {
  delete process.env.ENFUSION_MCP_DEBUG;
  if (home.dir) rmSync(home.dir, { recursive: true, force: true });
});

let counter = 0;
const newToken = () => {
  const token = `beef${(++counter).toString(16).padStart(28, "0")}`;
  tokens.push(token);
  return token;
};

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  delete process.env.ENFUSION_RUNTIME_ALLOWLIST;
});

type Params = Record<string, any>;
type Respond = (apiFunc: string, params: Params) => unknown;

const calls = (mock: { mock: { calls: unknown[][] } }) => mock.mock.calls.length;
const QUIET = { blockingDialog: async () => undefined };
const sent = (call: unknown[]) => JSON.parse(redact(JSON.stringify(call.slice(0, 2)))) as [string, Params];
const hasFile = (f: Fixture, token: string) => existsSync(join(f.tokenDir, `${token}.token`));

const live: Respond = (apiFunc, p) =>
  apiFunc === "EMCP_WB_RuntimeInspect"
    ? {
        status: "ok",
        message: "read 1 components",
        inPlayMode: 1,
        entityName: p.entityName,
        entityClass: "GenericEntity",
        components: ["", { class: "RT1_TestComponent", fields: ["", { name: "m_iCounter", type: "int", value: "7" }, "", { name: "m_sLabel", type: "string", value: "rt1" }], skipped: 1 }],
      }
    : { status: "ok", message: "called RT1_TestComponent.Bump", inPlayMode: 1, called: 1, returnType: p.returnType, returnValue: "12", withheld: 0, truncated: 0, returnLength: 2, receipt: p.receipt };

interface Options {
  respond?: Respond;
  state?: "owned" | "foreign" | "none";
  allowlist?: boolean;
  deps?: RuntimeDeps;
  call?: (apiFunc: string, params: Params, options: WorkbenchCallOptions) => Promise<unknown>;
  client?: WorkbenchClient;
  mockPlainCall?: boolean;
}

async function harness(opts: Options = {}, f: Fixture = fixture()) {
  if (opts.allowlist !== false) process.env.ENFUSION_RUNTIME_ALLOWLIST = f.allowFile;
  const call = vi.fn(
    opts.call ??
      (async (apiFunc: string, params: Params, options: WorkbenchCallOptions) => {
        options.onSend?.();
        return (opts.respond ?? live)(apiFunc, params);
      })
  );
  const ownership = vi.fn(async () => ({ state: opts.state ?? ("owned" as const), pid: 70, proc: { pid: 70, created: 7000, cmd: "wb.exe", ppid: 1 } }));
  if (opts.mockPlainCall && opts.client) opts.client.call = call as WorkbenchClient["call"];
  const server = new McpServer({ name: "t", version: "0" });
  if (f.config.profile !== undefined) registerTools(server, { ...loadConfig(), ...f.config });
  else registerRuntimeTools(server, f.config, opts.client ?? ({ ...QUIET, call, port: 5999 } as unknown as WorkbenchClient), {
    profileRoot: () => f.profileRoot,
    newToken,
    ownership,
    ...opts.deps,
  });
  const client = new Client({ name: "test", version: "0" });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  closers.push(() => server.close());
  const run = async (name: string, args: Params) => {
    const res = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    const text = res.content.map((c) => c.text).join("\n");
    output.push(text);
    return { text: redact(text), isError: !!res.isError };
  };
  const inspect = (entityName = "RT1_Target") => run("runtime_inspect", { entityName });
  const bump = (over: Params = {}) =>
    run("runtime_call", { entityName: "RT1_Target", componentClass: "RT1_TestComponent", method: "Bump", args: [{ type: "int", value: "5" }, { type: "string", value: "rt1" }], ...over });
  return { f, server, client, call, ownership, run, inspect, bump };
}

describe("registration", () => {
  const names = async (value: string | undefined) => {
    const saved = process.env.ENFUSION_RUNTIME_CALLS;
    if (value === undefined) delete process.env.ENFUSION_RUNTIME_CALLS;
    else process.env.ENFUSION_RUNTIME_CALLS = value;
    try {
      const server = new McpServer({ name: "t", version: "0" });
      registerTools(server, loadConfig());
      const client = new Client({ name: "test", version: "0" });
      const [near, far] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(far), client.connect(near)]);
      const tools = (await client.listTools()).tools;
      await server.close();
      return tools;
    } finally {
      if (saved === undefined) delete process.env.ENFUSION_RUNTIME_CALLS;
      else process.env.ENFUSION_RUNTIME_CALLS = saved;
    }
  };

  it.each([[""], ["0"], ["true"], ["1x"], ["01"]])("%j leaves the tool list as it is without the setting", async (value) => {
    const off = (await names(undefined)).map((t) => t.name);
    expect(off).not.toContain("runtime_inspect");
    expect(off).not.toContain("wb_diag_menu");
    expect((await names(value)).map((t) => t.name)).toEqual(off);
    expect(list(join(home.dir, ".enfusion-mcp", "scratch"))).toEqual([]);
  });

  it.each(["1", " 1 "])("%j adds exactly three tools", async (value) => {
    const off = (await names(undefined)).map((t) => t.name);
    const on = await names(value);
    expect(on.map((t) => t.name).filter((n) => !off.includes(n)).sort()).toEqual(["runtime_call", "runtime_inspect", "wb_diag_menu"]);
    expect(on).toHaveLength(off.length + 3);
    for (const tool of on.filter((t) => t.name.startsWith("runtime_") || t.name === "wb_diag_menu")) {
      for (const words of ["ENFUSION_RUNTIME_CALLS=1", "Play", "started", "untrusted"]) expect(tool.description).toContain(words);
      expect(tool.description).not.toMatch(/[\u2013\u2014]/);
    }
    const call = on.find((t) => t.name === "runtime_call")!.description!;
    expect(call).toContain("Only a componentClass and method listed");
    expect(call).toContain("not a security boundary");
  });
});

describe("check order", () => {
  async function inert(h: Awaited<ReturnType<typeof harness>>, run: () => Promise<{ text: string; isError: boolean }>, expected: string) {
    const sends = calls(h.call);
    const before = snapshot(h.f.base);
    const got = await run();
    expect(got.isError).toBe(true);
    expect(got.text).toContain(expected);
    expect(calls(h.call)).toBe(sends);
    expect(snapshot(h.f.base)).toEqual(before);
    return got;
  }

  const SHAPE: [string, Params, string][] = [
    ["an empty entity name", { entityName: "" }, "entityName"],
    ["a 257 byte entity name", { entityName: "é".repeat(128) + "a" }, "entityName"],
    ["a control character", { entityName: "a\u0085b" }, "entityName"],
    ["a class with ;", { componentClass: "A;" }, "componentClass"],
    ["a method with a space", { method: "Bu mp" }, "method"],
    ["10 args", { args: Array(10).fill({ type: "int", value: "1" }) }, "at most 9 args"],
    ["1.5 as int", { args: [{ type: "int", value: "1" }, { type: "int", value: "1.5" }] }, "args[1]: value is not a valid int"],
    ["an unknown arg type", { args: [{ type: "long", value: "1" }] }, "args[0]: type must be"],
  ];

  it.each(SHAPE)("refuses %s before anything else, with and without a token", async (_name, over, expected) => {
    const h = await harness();
    await inert(h, () => h.bump(over), expected);
    expect(h.ownership).not.toHaveBeenCalled();
    expect((await h.bump()).isError).toBe(false);
    await inert(h, () => h.bump(over), expected);
    if ("entityName" in over) await inert(h, () => h.inspect(over.entityName), expected);
  });

  it.each([
    ["unset", undefined],
    ["empty", ""],
  ])("with the allowlist %s, inspects with no allow lines and refuses calls", async (_name, value) => {
    if (value !== undefined) process.env.ENFUSION_RUNTIME_ALLOWLIST = value;
    const h = await harness({ allowlist: false });
    await inert(h, () => h.bump(), "no runtime allowlist: set ENFUSION_RUNTIME_ALLOWLIST");
    expect((await h.inspect()).isError).toBe(false);
    const token = tokens.at(-1)!;
    expect(digestFile(join(h.f.tokenDir, `${token}.token`))).toBe(digest(`${token}\n`));
    await inert(h, () => h.bump(), "no runtime allowlist");
  });

  it.each([
    ["invalid JSON", "[", "is not valid JSON"],
    ["not an array", "{}", "allowlist must be an array"],
    ["a bad entry", "[null]", "entry 0: not an object"],
    ["an unbacked entry", JSON.stringify([{ ...ENTRY, componentClass: "Nope" }]), "declares class Nope"],
  ])("refuses both tools with %s", async (_name, text, expected) => {
    const h = await harness();
    h.f.allow(text);
    await inert(h, () => h.inspect(), expected);
    await inert(h, () => h.bump(), expected);
    expect(h.ownership).not.toHaveBeenCalled();
  });

  it.each([
    ["another method", { method: "Reset" }],
    ["another case of the method", { method: "bump" }],
    ["another case of the class", { componentClass: "rt1_testcomponent" }],
  ])("refuses %s as not allowlisted", async (_name, over) => {
    const h = await harness();
    await inert(h, () => h.bump(over), "not allowlisted");
    expect(h.ownership).not.toHaveBeenCalled();
    await h.inspect();
    await inert(h, () => h.bump(over), "not allowlisted");
  });

  it.each([
    ["foreign", "refused: the Workbench on port 5999 was not started by this MCP"],
    ["none", "refused: the Workbench on port 5999 is not running"],
  ] as const)("refuses a %s Workbench", async (state, expected) => {
    const h = await harness({ state });
    await inert(h, () => h.inspect(), expected);
    await inert(h, () => h.bump(), expected);
  });

  it("refuses a non-local host without asking about ownership", async () => {
    const f = fixture();
    f.config.workbenchHost = "10.0.0.2";
    const h = await harness({}, f);
    await inert(h, () => h.bump(), "was not started by this MCP");
    expect(h.ownership).not.toHaveBeenCalled();
  });

  it("refuses a Workbench that stops being owned in a session that holds a token", async () => {
    let state: "owned" | "foreign" = "owned";
    const h = await harness({ deps: { ownership: async () => ({ state }) } });
    expect((await h.bump()).isError).toBe(false);
    state = "foreign";
    await inert(h, () => h.bump(), "was not started by this MCP");
    await inert(h, () => h.inspect(), "was not started by this MCP");
  });

  it("gives only the earlier step's refusal for two faults", async () => {
    const bad = await harness();
    bad.f.allow("[");
    const first = await inert(bad, () => bad.bump({ args: [{ type: "int", value: "x" }] }), "args[0]");
    expect(first.text).not.toContain("allowlist");

    const unlisted = await harness({ state: "foreign" });
    await inert(unlisted, () => unlisted.bump({ method: "Reset" }), "not allowlisted");
    expect(unlisted.ownership).not.toHaveBeenCalled();

    const f = fixture();
    rmSync(f.profile, { recursive: true });
    const foreign = await harness({ state: "foreign" }, f);
    const got = await inert(foreign, () => foreign.bump(), "was not started by this MCP");
    expect(got.text).not.toContain("profile");
  });

  it("makes no handler call when the token file cannot be made", async () => {
    const f = fixture();
    rmSync(f.profile, { recursive: true });
    const h = await harness({}, f);
    await inert(h, () => h.bump(), f.profile);
    await inert(h, () => h.inspect(), f.profile);
  });

  it("makes one token for concurrent first calls", async () => {
    const h = await harness();
    const made = tokens.length;
    const results = await Promise.all([h.inspect(), h.bump()]);
    expect(results.map((r) => r.isError)).toEqual([false, false]);
    expect(tokens.length).toBe(made + 1);
    expect(h.call.mock.calls.map((c) => c[1].token === tokens.at(-1))).toEqual([true, true]);
  });

  it("refuses after the token file is deleted, without a call or a new file", async () => {
    const h = await harness();
    await h.inspect();
    unlinkSync(join(h.f.tokenDir, `${tokens.at(-1)}.token`));
    await inert(h, () => h.bump(), "session token file is gone; start a new session");
    await inert(h, () => h.inspect(), "session token file is gone; start a new session");
  });
});

describe("rejected arguments", () => {
  const ARG = { type: "int", value: "5" };

  it("repeats no key or value, also when they are the held token", async () => {
    const h = await harness();
    expect((await h.bump()).isError).toBe(false);
    const token = tokens.at(-1)!;
    const call = { entityName: "RT1_Target", componentClass: "RT1_TestComponent", method: "Bump" };
    const cases: [string, Params, string | undefined][] = [
      ["runtime_inspect", { entityName: "RT1_Target", [token]: 1 }, "arguments: unexpected key"],
      ["runtime_call", { ...call, args: [ARG], [token]: token }, "arguments: unexpected key"],
      ["runtime_call", { ...call, args: [{ ...ARG, [token]: 1 }] }, "args[0]: unexpected key"],
      ["runtime_call", { ...call, args: JSON.stringify([ARG, { ...ARG, [token]: 1 }]) }, "args[1]: unexpected key"],
      ["runtime_call", { ...call, args: [ARG, { ...ARG, [token]: token }] }, "args[1]: unexpected key"],
      ["runtime_inspect", { entityName: { [token]: token } }, undefined],
      ["runtime_call", { ...call, args: [{ type: "int", value: [token] }] }, undefined],
      ["runtime_call", { ...call, args: token }, undefined],
    ];
    for (const [name, args, expected] of cases) {
      const got = await h.run(name, args);
      expect(got.isError).toBe(true);
      expect(got.text).not.toContain("<token>");
      if (expected) expect(got.text).toBe(expected);
      else expect(got.text).toContain("Input validation error");
    }
    expect(calls(h.call)).toBe(1);
  });

  const CALL = '"entityName":"RT1_Target","componentClass":"RT1_TestComponent","method":"Bump"';
  const ARG_JSON = '"type":"int","value":"5"';

  const raw = (token: string): [string, string, string][] =>
    ['"__proto__"', '"constructor"', '"prototype"', `"${token}"`].flatMap((key): [string, string, string][] =>
      [`${JSON.stringify(token)}`, "{}", "null"].flatMap((value): [string, string, string][] => [
        ["runtime_inspect", `{"entityName":"RT1_Target",${key}:${value}}`, "arguments: unexpected key"],
        ["runtime_call", `{${CALL},"args":[],${key}:${value}}`, "arguments: unexpected key"],
        ["runtime_call", `{${CALL},"args":[{${ARG_JSON},${key}:${value}}]}`, "args[0]: unexpected key"],
        ["runtime_call", `{${CALL},"args":[{${ARG_JSON}},{${ARG_JSON},${key}:${value}}]}`, "args[1]: unexpected key"],
      ])
    );

  it("refuses __proto__, constructor and token-named keys as supplied, before any other step", async () => {
    const h = await harness();
    expect((await h.bump()).isError).toBe(false);
    const asked = calls(h.ownership);
    const before = snapshot(h.f.base);
    for (const [name, json, expected] of raw(tokens.at(-1)!)) {
      expect(await h.run(name, JSON.parse(json))).toEqual({ text: expected, isError: true });
    }
    expect(await h.run("runtime_inspect", JSON.parse('{"entityName":"","__proto__":1}'))).toEqual({ text: "arguments: unexpected key", isError: true });
    expect(calls(h.ownership)).toBe(asked);
    expect(calls(h.call)).toBe(1);
    expect(snapshot(h.f.base)).toEqual(before);
    expect((await h.bump()).isError).toBe(false);
  });

  it("refuses them from the bytes of a stdio line", async () => {
    const f = fixture();
    const ownership = vi.fn(async () => ({ state: "owned" as const }));
    const call = vi.fn();
    const server = new McpServer({ name: "t", version: "0" });
    registerRuntimeTools(server, f.config, { ...QUIET, call, port: 5999 } as unknown as WorkbenchClient, { ownership });
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let out = "";
    stdout.on("data", (d) => (out += d));
    await server.connect(new StdioServerTransport(stdin, stdout));
    closers.push(() => server.close());
    const lines = [
      `{${CALL},"args":[],"__proto__":1}`,
      `{${CALL},"args":[{${ARG_JSON},"__proto__":{}}]}`,
      `{${CALL},"constructor":1}`,
    ];
    lines.forEach((args, i) => stdin.write(`{"jsonrpc":"2.0","id":${i},"method":"tools/call","params":{"name":"runtime_call","arguments":${args}}}\n`));
    await vi.waitFor(() => expect(out.trim().split("\n")).toHaveLength(3));
    expect(out.trim().split("\n").map((line) => JSON.parse(line).result.content[0].text)).toEqual(["arguments: unexpected key", "args[0]: unexpected key", "arguments: unexpected key"]);
    expect(calls(ownership)).toBe(0);
    expect(calls(call)).toBe(0);
    expect(list(f.tokenDir)).toEqual([]);
  });
});

describe("one key check per transport", () => {
  type Message = { id?: number; result?: { content?: { text: string }[] } };
  class Reusable {
    sent: Message[] = [];
    failStart = false;
    onmessage?: (message: any, extra?: any) => void;
    onclose?: () => void;
    onerror?: (error: Error) => void;
    async start() {
      if (this.failStart) throw new Error("cannot start");
    }
    async send(message: any) {
      this.sent.push(message);
    }
    async close() {
      this.onclose?.();
    }
  }

  const ownership = async () => ({ state: "foreign" as const });
  function made() {
    const f = fixture();
    const server = new McpServer({ name: "t", version: "0" });
    registerRuntimeTools(server, f.config, { ...QUIET, call: vi.fn(), port: 5999 } as unknown as WorkbenchClient, { ownership });
    closers.push(() => server.close());
    return server;
  }

  async function oneCheck(transport: Reusable) {
    transport.sent = [];
    transport.onmessage!(JSON.parse('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"runtime_inspect","arguments":{"entityName":"RT1_Target","__proto__":1}}}'));
    transport.onmessage!({ jsonrpc: "2.0", id: 2, method: "ping" });
    transport.onmessage!({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "runtime_inspect", arguments: { entityName: "RT1_Target" } } });
    await vi.waitFor(() => expect(transport.sent.length).toBeGreaterThanOrEqual(3));
    await new Promise((done) => setImmediate(done));
    expect(transport.sent.map((m) => m.id).sort()).toEqual([1, 2, 3]);
    expect(transport.sent.find((m) => m.id === 1)!.result!.content![0].text).toBe("arguments: unexpected key");
  }

  class Wrapping extends Reusable {
    private wrapped?: Reusable["onmessage"];
    constructor() {
      super();
      Object.defineProperty(this, "onmessage", {
        get: () => this.wrapped,
        set: (handler: Reusable["onmessage"]) => (this.wrapped = handler && ((message, extra) => handler(message, extra))),
      });
    }
  }

  it.each([
    ["a forwarding onmessage wrapper", () => new Reusable(), true],
    ["a setter that wraps callbacks", () => new Wrapping(), false],
  ])("answers each request once after a close and reconnect with %s", async (_name, make, forward) => {
    const server = made();
    const transport = make();
    for (const next of [server, server, server, made()]) {
      await next.connect(transport);
      if (forward) {
        const inner = transport.onmessage!;
        transport.onmessage = (message, extra) => inner(message, extra);
      }
      await oneCheck(transport);
      await next.close();
    }
  });

  it("leaves a connected transport alone on a rejected second connect", async () => {
    const server = made();
    const transport = new Reusable();
    await server.connect(transport);
    const check = transport.onmessage;
    await expect(server.connect(transport)).rejects.toThrow("Already connected");
    expect(transport.onmessage === check).toBe(true);
    expect(Object.hasOwn(transport, "start")).toBe(false);
    await oneCheck(transport);
  });

  it("has one check after reconnects, also by another server", async () => {
    const server = made();
    const transport = new Reusable();
    const seen = vi.fn();
    transport.onmessage = seen;
    for (const next of [server, server, made()]) {
      await next.connect(transport);
      seen.mockClear();
      await oneCheck(transport);
      expect(seen).toHaveBeenCalledTimes(2);
      await next.close();
    }
  });

  it.each(["its own handler", "a closed connection's"])("puts start and onmessage back when connect fails, with %s there", async (what) => {
    const transport = new Reusable();
    transport.onmessage = () => {};
    if (what === "a closed connection's") {
      const earlier = made();
      await earlier.connect(transport);
      await earlier.close();
    }
    const before = transport.onmessage;
    transport.failStart = true;
    await expect(made().connect(transport)).rejects.toThrow("cannot start");
    expect(transport.onmessage === before).toBe(true);
    expect(Object.hasOwn(transport, "start")).toBe(false);

    const own = async () => {
      throw new Error("own start");
    };
    transport.start = own;
    await expect(made().connect(transport)).rejects.toThrow("own start");
    expect(transport.start === own).toBe(true);
    expect(transport.onmessage === before).toBe(true);
  });
});

describe("ownership at the send", () => {
  it("sends nothing when the Workbench changes hands after the token is made", async () => {
    let queries = 0;
    const h = await harness({ deps: { ownership: async () => ({ state: ++queries === 1 ? "owned" : "foreign" }) } });
    expect(await h.bump()).toEqual({ text: "refused: the Workbench on port 5999 was not started by this MCP", isError: true });
    expect(calls(h.call)).toBe(0);
    expect(hasFile(h.f, tokens.at(-1)!)).toBe(true);
    expect(list(h.f.tokenDir)).toEqual(["<token>.token"]);
    await h.server.close();
    expect(list(h.f.tokenDir)).toEqual(["<token>.token"]);
  });

  it.each(["runtime_inspect", "runtime_call"])("sends nothing from %s when the token file goes while the last ownership query is pending", async (tool) => {
    let queries = 0;
    let release: ((o: { state: "owned" }) => void) | undefined;
    const h = await harness({ deps: { ownership: () => (++queries === 2 ? new Promise((resolve) => (release = resolve)) : Promise.resolve({ state: "owned" })) } });
    const pending = tool === "runtime_inspect" ? h.inspect() : h.bump();
    await vi.waitFor(() => expect(release).toBeDefined());
    const token = tokens.at(-1)!;
    unlinkSync(join(h.f.tokenDir, `${token}.token`));
    release!({ state: "owned" });
    expect(await pending).toEqual({ text: "session token file is gone; start a new session", isError: true });
    expect(calls(h.call)).toBe(0);
    expect(list(h.f.tokenDir)).toEqual([]);
  });
});

describe("calls and replies", () => {
  it("sends one inspect and normalizes the reply", async () => {
    const h = await harness();
    const got = await h.inspect();
    expect(got.isError).toBe(false);
    expect(got.text).toMatch(/^ok \(untrusted game data\)/);
    const reply = JSON.parse(got.text.slice(got.text.indexOf("{")));
    expect(reply.inPlayMode).toBe(true);
    expect(reply.components).toEqual([{ class: "RT1_TestComponent", fields: [{ name: "m_iCounter", type: "int", value: "7" }, { name: "m_sLabel", type: "string", value: "rt1" }], skipped: 1 }]);
    expect(calls(h.call)).toBe(1);
    expect(sent(h.call.mock.calls[0])).toEqual(["EMCP_WB_RuntimeInspect", { token: "<token>", entityName: "RT1_Target" }]);
    expect(h.call.mock.calls[0][1].token === tokens.at(-1)).toBe(true);
    expect(h.call.mock.calls[0][2]).not.toHaveProperty("timeout");
  });

  it.each([1, true])("sends one call with a receipt and the allowlisted return type, called %j", async (called) => {
    const h = await harness({ respond: (a, p) => ({ ...(live(a, p) as object), called }) });
    const got = await h.bump();
    expect(got.isError).toBe(false);
    expect(calls(h.call)).toBe(1);
    const [apiFunc, params] = sent(h.call.mock.calls[0]);
    expect(h.call.mock.calls[0][1].token === tokens.at(-1)).toBe(true);
    expect(apiFunc).toBe("EMCP_WB_RuntimeCall");
    expect(params).toEqual({
      token: "<token>",
      receipt: expect.stringMatching(/^[0-9a-f-]{36}$/),
      entityName: "RT1_Target",
      componentClass: "RT1_TestComponent",
      method: "Bump",
      args: [{ type: "int", value: "5" }, { type: "string", value: "rt1" }],
      returnType: "int",
    });
    expect(got.text).toContain(`receipt: ${params.receipt}; the EMCP_RT begin and end lines for it are in Workbench's console.log`);
    const reply = JSON.parse(got.text.slice(got.text.indexOf("{")));
    expect(reply).toMatchObject({ called: true, returnValue: "12", withheld: false, truncated: false, inPlayMode: true, returnLength: 2 });
  });

  it("gives a new receipt for each call", async () => {
    const h = await harness();
    await h.bump();
    await h.bump();
    expect(h.call.mock.calls[0][1].receipt).not.toBe(h.call.mock.calls[1][1].receipt);
  });

  it("reports a refusal with the handler's message and play flag", async () => {
    const h = await harness({ respond: (_a, p) => ({ status: "refused", message: "not in Play: start Play and retry", inPlayMode: 0, called: 0, receipt: p.receipt }) });
    for (const got of [await h.inspect(), await h.bump()]) {
      expect(got.isError).toBe(true);
      expect(got.text).toContain("not in Play: start Play and retry");
      expect(got.text).toContain("inPlayMode: false");
      expect(got.text).not.toContain("ENFUSION_WORKBENCH_PROFILE");
    }
    expect(calls(h.call)).toBe(2);
  });

  it("names the written folder when the token is not accepted", async () => {
    const h = await harness({ respond: () => ({ status: "refused", message: "token not accepted", inPlayMode: 0 }) });
    const got = await h.inspect();
    expect(got.isError).toBe(true);
    expect(got.text).toContain(`The token file was written under ${h.f.profile}; that must be Workbench's $profile: folder`);
    expect(got.text).toContain("ENFUSION_WORKBENCH_PROFILE");
  });

  const CALL_BAD: [string, (ok: Params) => unknown][] = [
    ["no status", ({ status, ...rest }) => rest],
    ["status error", (ok) => ({ ...ok, status: "error" })],
    ["called 0", (ok) => ({ ...ok, called: 0 })],
    ["called 2", (ok) => ({ ...ok, called: 2 })],
    ['called "yes"', (ok) => ({ ...ok, called: "yes" })],
    ["no called", ({ called, ...rest }) => rest],
    ["another receipt", (ok) => ({ ...ok, receipt: "r-other" })],
    ["no receipt", ({ receipt, ...rest }) => rest],
    ['withheld "0"', (ok) => ({ ...ok, withheld: "0" })],
    ['truncated "no"', (ok) => ({ ...ok, truncated: "no" })],
    ["inPlayMode 2", (ok) => ({ ...ok, inPlayMode: 2 })],
    ["a string", () => "ok"],
    ["null", () => null],
    ["an array", (ok) => [ok]],
  ];

  it.each(CALL_BAD)("never takes a call reply with %s as ok", async (_name, change) => {
    const h = await harness({ respond: (a, p) => change(live(a, p) as Params) });
    const got = await h.bump();
    expect(got.isError).toBe(true);
    expect(got.text).toBe(`unexpected reply from the handler; outcome unknown (receipt ${h.call.mock.calls[0][1].receipt})`);
    expect(calls(h.call)).toBe(1);
  });

  const INSPECT_BAD: [string, (ok: Params) => unknown][] = [
    ["no status", ({ status, ...rest }) => rest],
    ["status error", (ok) => ({ ...ok, status: "error" })],
    ["another entity", (ok) => ({ ...ok, entityName: "Other" })],
    ["inPlayMode 0", (ok) => ({ ...ok, inPlayMode: 0 })],
    ['inPlayMode "true"', (ok) => ({ ...ok, inPlayMode: "true" })],
    ["no components", ({ components, ...rest }) => rest],
    ["components not an array", (ok) => ({ ...ok, components: {} })],
    ["a number", () => 1],
    ["null", () => null],
    ["an array", (ok) => [ok]],
  ];

  it.each(INSPECT_BAD)("never takes an inspect reply with %s as ok", async (_name, change) => {
    const h = await harness({ respond: (a, p) => change(live(a, p) as Params) });
    expect(await h.inspect()).toEqual({ text: "unexpected reply from the handler", isError: true });
    expect(calls(h.call)).toBe(1);
  });

  const failing = (sent: boolean, error: Error) => async (_a: string, _p: Params, options: WorkbenchCallOptions) => {
    if (sent) options.onSend?.();
    throw error;
  };

  it("says a failure before the send was not sent", async () => {
    const h = await harness({ call: failing(false, new WorkbenchError("Cannot connect", "CONNECTION_REFUSED")) });
    expect(await h.inspect()).toEqual({ text: "not sent: Cannot connect", isError: true });
    expect(await h.bump()).toEqual({ text: "not sent: Cannot connect", isError: true });
    expect(calls(h.call)).toBe(2);
  });

  it.each([
    ["a timeout", new WorkbenchError('Workbench call timed out after 10000ms', "TIMEOUT")],
    ["a dropped connection", new WorkbenchError("Connection closed without response", "PROTOCOL_ERROR")],
  ])("reports %s after the send as no reply or outcome unknown", async (_name, error) => {
    const h = await harness({ call: failing(true, error) });
    expect(await h.inspect()).toEqual({ text: `no reply: ${error.message}`, isError: true });
    const got = await h.bump();
    const receipt = h.call.mock.calls[1][1].receipt;
    expect(got.isError).toBe(true);
    expect(got.text).toContain(`outcome unknown: the call was sent (receipt ${receipt}); look for EMCP_RT begin/end ${receipt} in console.log`);
    expect(calls(h.call)).toBe(2);
  });

  const held = "reply withheld: it held the session token";

  it.each([
    ["a field value", (_a: string, p: Params) => ({ ...(live("EMCP_WB_RuntimeInspect", p) as Params), components: [{ class: "A", fields: [{ name: "n", type: "string", value: `x${p.token}` }] }] })],
    ["a dropped row", (_a: string, p: Params) => ({ ...(live("EMCP_WB_RuntimeInspect", p) as Params), components: [p.token] })],
    ["an unused key", (_a: string, p: Params) => ({ ...(live("EMCP_WB_RuntimeInspect", p) as Params), [p.token]: 1 })],
    ["a refusal message", (_a: string, p: Params) => ({ status: "refused", message: `no ${p.token}` })],
    ["an unexpected reply", (_a: string, p: Params) => p.token],
  ])("withholds a reply with the token in %s", async (_name, respond) => {
    const h = await harness({ respond });
    expect(await h.inspect()).toEqual({ text: held, isError: true });
  });

  it("withholds a return value and an error text that hold the token", async () => {
    const returned = await harness({ respond: (a, p) => ({ ...(live(a, p) as Params), returnValue: p.token }) });
    expect(await returned.bump()).toEqual({ text: held, isError: true });
    const thrown = await harness({
      call: async (_a, p, options) => {
        options.onSend?.();
        throw new Error(`bad payload ${p.token}`);
      },
    });
    expect(await thrown.inspect()).toEqual({ text: held, isError: true });
    expect(await thrown.bump()).toEqual({ text: held, isError: true });
  });

  it("names the folder only in a file error about the token file", async () => {
    const h = await harness({
      deps: {
        open: (path) => {
          throw Object.assign(new Error(`EPERM: open '${path}'`), { code: "EPERM" });
        },
      },
    });
    const got = await h.inspect();
    expect(got).toEqual({ text: `refused: could not create the token file in ${h.f.tokenDir} (EPERM)`, isError: true });
  });
});

const getDiag = { action: "get", enumType: "SCR_DebugMenuID", name: "DEBUGUI_GAME_CURSOR_TARGET_PREFAB" };
const fullName = `${getDiag.enumType}.${getDiag.name}`;
const diagReply = (p: Params) => ({
  status: "ok", message: "", inPlayMode: 1, receipt: p.receipt, name: p.name, enumType: p.enumType,
  before: "0", after: p.value || "1", written: p.action === "get" ? 0 : 1,
});
const rangeName = "DEBUGUI_UI_SET_DPI_SCALE";
const refused = (text: string) => ({ text, isError: true });
const writeOk = (p: Params, before: string, after: string) =>
  `ok: ${p.enumType}.${p.name} ${before} -> ${after} (untrusted game data)\nreceipt: ${p.receipt}; the EMCP_DIAG begin and end lines for it are in Workbench's console.log`;
const noReply = (action: string, receipt: string, reason: string) => action === "get" ? `no reply: ${reason}` :
  `outcome unknown: the request was sent (receipt ${receipt}); read the value with action get; console.log records write attempts under receipt ${receipt}; the log lines alone do not confirm a write\nreason: ${reason}`;

describe("wb_diag_menu", () => {
  async function diag(opts: Options = {}, f = fixture()) {
    const wb = opts.client ?? new WorkbenchClient(f.config.workbenchHost, 5999, f.config);
    const issued = vi.spyOn(wb, "issuePinned").mockReturnValue({ authority: { pid: 70, created: 7000 } });
    const bound = vi.spyOn(wb, "callPinned").mockImplementation(async (api, p) => {
      let sent = false;
      try {
        return { kind: "answered", result: opts.call ? await opts.call(api, p, { onSend: () => (sent = true) })
          : opts.respond ? opts.respond(api, p) : diagReply(p) };
      } catch (e) {
        if (!opts.call) throw e;
        return { kind: sent ? "lost" : "refused", why: (e as Error).message };
      }
    });
    closers.push(async () => { bound.mockRestore(); issued.mockRestore(); });
    const h = await harness({ ...opts, client: wb, mockPlainCall: true }, f);
    const run = (over: Params = {}) => h.run("wb_diag_menu", { ...getDiag, ...over });
    const count = (n: number, files = n ? 1 : 0) => {
      expect(calls(bound)).toBe(n);
      expect(calls(h.call)).toBe(0);
      expect(list(h.f.tokenDir)).toEqual(files ? ["<token>.token"] : []);
    };
    const params = () => sent(bound.mock.calls.at(-1)!)[1];
    return { ...h, run, count, params, bound };
  }

  const unlisted = (name: string, enumType = getDiag.enumType): [Params, string] => [
    { name, enumType }, `refused: ${enumType}.${name} is not on the supported entry list; nothing was sent`,
  ];
  const bad: [Params, string][] = [
    ...["DEBUGUI_UNLISTED", rangeName.toLowerCase(), "DM_REND_SHOWVOLUMETRICRAYS", "NO_SUCH_ENTRY", getDiag.name.toLowerCase()].map(n => unlisted(n)),
    unlisted(rangeName, "EDiagMenu"),
    [{ name: "NO_SUCH_ENTRY", action: "set", value: "bad" }, unlisted("NO_SUCH_ENTRY")[1]],
    unlisted(getDiag.name, "EDiagMenu"), unlisted("NO_SUCH_ENTRY", "EDiagMenu"),
    ...["", "a".repeat(65), "1a", "a b", "a;b", "a.b"].map((name): [Params, string] => [{ name }, "name: not an identifier of up to 64 characters"]),
    ...["EDiagMenuX", "scr_debugmenuid", "DiagMenu", "SCR_DebugMenuID "].map((enumType): [Params, string] => [{ enumType }, "enumType: must be SCR_DebugMenuID or EDiagMenu"]),
    [{ enumType: "EDiagMenuGame" }, "enumType: EDiagMenuGame has no entry name that resolves on this Workbench; use SCR_DebugMenuID or EDiagMenu"],
    ...["true", 1, 0, null, {}, []].map((range): [Params, string] => [{ range }, "range: must be true or false"]),
    ...[getDiag, { enumType: "EDiagMenu", name: "DM_REND_SHOWVOLUMETRICRAYS" }].map((p): [Params, string] =>
      [{ ...p, range: true }, `refused: ${p.enumType}.${p.name} is a plain entry, not a range; nothing was sent`]),
    [{ name: rangeName, range: false }, `refused: SCR_DebugMenuID.${rangeName} is a range entry; nothing was sent`],
    ...[{}, { range: true }].map((kind): [Params, string] =>
      [{ name: rangeName, action: "toggle", ...kind }, "action: toggle is for plain entries; use set on a range entry"]),
    ...["NaN", "nan", "Infinity", "-Infinity", "1e3", "1e39", "1234567890", "0.1234567890", ".5", "5.", "+1", "0x1", "", " 1", "1,5"]
      .map((value): [Params, string] => [{ name: rangeName, action: "set", value }, "value: not a decimal number with up to 9 digits before and after the point"]),
    [{ action: "other" }, "action: must be get, set or toggle"],
    [{ action: "set" }, "value: set needs a value"],
    ...["get", "toggle"].map((action): [Params, string] => [{ action, value: "1" }, "value: only set takes a value"]),
    ...["0.5", "1.0", "-0.1", "1e3", "0x1", "+1", "", "2147483648", "-2147483649"].map((value): [Params, string] => [{ action: "set", value }, "value: not a whole number from -2147483648 to 2147483647"]),
    ...["01", "007", "-0", "-00"].map((value): [Params, string] => [{ action: "set", value }, "value: write the whole number without leading zeros or a minus sign on zero"]),
    ...["unexpected", "__proto__", "constructor", "id"].map((k): [Params, string] => [{ [k]: 1 }, "arguments: unexpected key"]),
  ];
  it.each(bad)("refuses %j before ownership, file or send", async (over, expected) => {
    const h = await diag();
    expect(await h.run(over)).toEqual(refused(expected));
    expect(calls(h.ownership)).toBe(0);
    h.count(0);
  });
  it.each(["action", "enumType", "name", "value"])("leaves a JSON number for %s to SDK validation", async (k) => {
    const h = await diag();
    expect(await h.run({ [k]: 42 })).toEqual(refused(expect.stringContaining("Input validation error")));
    h.count(0);
  });
  it.each(["W2", "W3", "W4", "W5", "W6", "W7", "W8", "W9"])("refuses lane %s first", async (lane) => {
    const f = fixture();
    f.config.lane = lane;
    const h = await diag({}, f);
    for (const over of [{}, { unexpected: 1 }, { range: true }])
      expect(await h.run(over)).toEqual(refused(`Refused on lane ${lane}: wb_diag_menu is not available on lane copies in this version. Nothing was sent to Workbench. Nothing was written. A lane copy needs a separately identified Workbench. Use the bundled new-workbench-lane.ps1 for fresh copies of supported builds. For one Workbench, remove ENFUSION_WORKBENCH_LANE and ENFUSION_WORKBENCH_PORT from this server's settings.`));
    expect(calls(h.ownership)).toBe(0);
    h.count(0);
  });
  it.each(["foreign", "none", "remote", "unreadable"])("refuses %s ownership before token creation", async (state) => {
    const f = fixture();
    if (state === "remote") f.config.workbenchHost = "10.0.0.2";
    const h = await diag({ deps: { ownership: async () => ({ state: state === "none" || state === "foreign" ? state : "owned", pid: 70 }) } }, f);
    const why = state === "none" ? "is not running" : state === "unreadable" ? "cannot be identified (its start time was not read)" : "was not started by this MCP";
    expect(await h.run()).toEqual(refused(`refused: the Workbench on port 5999 ${why}`));
    h.count(0);
  });
  it("refuses the profile session before reading range", async () => {
    const f = fixture();
    f.config.profile = "a";
    vi.stubEnv("ENFUSION_RUNTIME_CALLS", "1");
    try {
      const h = await diag({}, f);
      await expect(h.run({ range: true })).rejects.toMatchObject({
        message: "MCP error -32602: MCP error -32602: Tool wb_diag_menu is not available in profile sessions; use a stdio session for it.",
      });
      h.count(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it.each(["0", "1", "-1", "2147483647", "-2147483648"])("accepts canonical plain value %s", async (value) => {
    const h = await diag();
    const result = await h.run({ action: "set", value });
    h.count(1);
    expect(result).toEqual({ text: writeOk(h.params(), "0", value), isError: false });
  });
  it.each(["01", "0.50", "1.0"])("accepts range decimal spelling %s", async (value) => {
    const h = await diag();
    const result = await h.run({ name: rangeName, action: "set", value });
    h.count(1);
    expect(result).toEqual({ text: writeOk(h.params(), "0", value), isError: false });
  });
  it.each([true, false])("checks the listed kind %s without forwarding it", async (range) => {
    const name = range ? rangeName : getDiag.name;
    const h = await diag();
    expect(await h.run({ name, range })).toEqual({ text: `ok: SCR_DebugMenuID.${name} = 0 (untrusted game data)`, isError: false });
    h.count(1);
    expect(h.params()).toEqual({ token: "<token>", receipt: expect.stringMatching(/^[0-9a-f-]{36}$/), enumType: getDiag.enumType, name, action: "get", value: "" });
  });
  it.each([
    ["0.75", "0.75", true], ["1", "1", true], ["-1", "-1", true], ["0", "0", true],
    ["0.25", "0", false], ["0.1", "0.5", false], ["0.00001", "0", true], ["-0.0001", "0", true],
    ["0", "0.0001", true], ["0", "0.00011", false], ["500", "500.03", true],
  ] as const)("compares range set %s with read-back %s", async (value, after, ok) => {
    const h = await diag({ respond: (_a, p) => ({ ...diagReply(p), after }) });
    const got = await h.run({ name: rangeName, action: "set", value });
    h.count(1);
    expect(got).toEqual(ok ? { text: writeOk(h.params(), "0", after), isError: false } :
      refused(`read back differs: asked ${value}, read back ${after} (before 0). Sent once; not repeated. A range entry drops a write when it is not registered in this world, and clamps a value to its registered limits.\nreceipt: ${h.params().receipt}`));
  });
  it.each([
    ...["NaN", "inf", "1e999", "", "1.2.3"].flatMap(v => [{ before: v }, { after: v }]),
    { written: false }, { receipt: "other" },
  ])("rejects malformed range write reply %j", async (fields) => {
    const h = await diag({ respond: (_a, p) => ({ ...diagReply(p), ...fields }) });
    const got = await h.run({ name: rangeName, action: "set", value: "1" });
    h.count(1);
    expect(got).toEqual(refused(`unexpected reply from the handler; outcome unknown (receipt ${h.params().receipt})`));
  });
  it.each([true, false])("reads range get and set with boolean flags: %s", async (booleans) => {
    const h = await diag({ respond: (_a, p) => ({ ...diagReply(p), before: "1e0",
      inPlayMode: booleans ? true : 1, written: booleans ? p.action === "set" : Number(p.action === "set") }) });
    expect(await h.run({ name: rangeName })).toEqual({ text: `ok: SCR_DebugMenuID.${rangeName} = 1e0 (untrusted game data)`, isError: false });
    h.count(1);
    const got = await h.run({ name: rangeName, action: "set", value: "1" });
    h.count(2);
    expect(got).toEqual({ text: writeOk(h.params(), "1e0", "1"), isError: false });
  });
  it("shares the allowlist refusal with runtime_inspect", async () => {
    const h = await diag();
    h.f.allow("[");
    const expected = await h.inspect();
    expect(expected).toEqual(refused(expect.stringContaining("is not valid JSON")));
    expect(await h.run()).toEqual(expected);
    expect(calls(h.ownership)).toBe(0);
    h.count(0);
  });
  it("works without an allowlist but refuses if the token file disappears", async () => {
    const h = await diag({ allowlist: false });
    expect(await h.run()).toEqual({ text: `ok: ${fullName} = 0 (untrusted game data)`, isError: false });
    h.count(1);
    const token = tokens.at(-1)!;
    expect(digestFile(join(h.f.tokenDir, `${token}.token`))).toBe(digest(`${token}\n`));
    unlinkSync(join(h.f.tokenDir, `${token}.token`));
    expect(await h.run()).toEqual(refused("session token file is gone; start a new session"));
    h.count(1, 0);
  });
  it("creates the shared runtime_call token with its allow lines on first use", async () => {
    const h = await diag();
    expect((await h.run()).isError).toBe(false);
    h.count(1);
    expect((await h.bump()).isError).toBe(false);
    expect(calls(h.call)).toBe(1);
    expect(list(h.f.tokenDir)).toEqual(["<token>.token"]);
    expect(h.bound.mock.calls[0][1].token === h.call.mock.calls[0][1].token).toBe(true);
    expect(readFileSync(join(h.f.tokenDir, `${tokens.at(-1)}.token`), "utf8").split("\n").slice(1).join("\n")).toContain("Bump");
  });
  it.each([
    ["get", "not in Play: start Play and retry", 0], ["set", "not in Play: start Play and retry", 0],
    ["get", `unknown entry: ${fullName}`, 1], ["toggle", "no diag menu on this Workbench", 1], ["get", "token not accepted", 0],
  ] as const)("reports %s refusal %s", async (action, message, inPlayMode) => {
    const h = await diag({ respond: () => ({ status: "refused", message, inPlayMode, written: 0 }) });
    const got = await h.run(action === "set" ? { action, value: "1" } : { action });
    h.count(1);
    expect(got).toEqual(refused(`refused by the handler: ${message}\ninPlayMode: ${!!inPlayMode}` +
      (action === "get" ? "" : `\nreceipt: ${h.params().receipt} (console.log records write attempts under it; the log lines alone do not confirm a write)`) +
      (message !== "token not accepted" ? "" : `\nThe token file was written under ${h.f.profile}; that must be Workbench's $profile: folder (otherwise set ENFUSION_WORKBENCH_PROFILE to the parent of Workbench's $profile: folder).`)));
  });
  it.each([
    ["toggle", "DEBUGUI_INPUT_MANAGER", "2", "0"], ["toggle", getDiag.name, "0", "1"],
    ["set", "DEBUGUI_NEWTUTORIAL_DISABLE_COURSE_REQUIREMENTS", "0", "1"], ["set", "DM_REND_SHOWVOLUMETRICRAYS", "1", "0"],
  ])("judges the %s read-back of %s (%s to %s)", async (action, name, before, after) => {
    const h = await diag({ respond: (_a, p) => ({ ...diagReply(p), before, after }) });
    const enumType = name.startsWith("DM_") ? "EDiagMenu" : getDiag.enumType;
    const got = await h.run({ action, enumType, name, ...(action === "set" ? { value: after } : {}) });
    h.count(1);
    const p = h.params();
    expect(p).toEqual({ token: "<token>", receipt: expect.stringMatching(/^[0-9a-f-]{36}$/), enumType, name, action, value: action === "set" ? after : "" });
    expect(got).toEqual({ text: writeOk(p, before, after), isError: false });
  });
  it.each(["toggle", "set"])("reports a different %s read-back without retrying", async (action) => {
    const h = await diag({ respond: (_a, p) => ({ ...diagReply(p), after: "2" }) });
    const got = await h.run({ action, ...(action === "set" ? { value: "1" } : {}) });
    h.count(1);
    expect(got).toEqual(refused(`read back differs: asked 1, read back 2 (before 0). Sent once; not repeated.\nreceipt: ${h.params().receipt}`));
  });
  it.each([
    ["get", { status: undefined }], ["get", { receipt: "other" }], ["set", { enumType: "EDiagMenu" }],
    ["get", { name: "other" }], ["set", { inPlayMode: 0 }], ["get", { before: "0.5" }],
    ["toggle", { after: "2147483648" }], ["set", { written: 0 }], ["get", { written: 1 }], ["get", { written: "false" }],
    ["get", null], ["set", null],
  ] as const)("rejects malformed %s reply %j", async (action, fields) => {
    const h = await diag({ respond: (_a, p) => fields === null ? null : { ...diagReply(p), ...fields } });
    const got = await h.run({ action, ...(action === "set" ? { value: "1" } : {}) });
    h.count(1);
    expect(got).toEqual(refused("unexpected reply from the handler" + (action === "get" ? "" : `; outcome unknown (receipt ${h.params().receipt})`)));
  });
  it.each(["get", "set"])("also accepts JSON booleans on %s", async (action) => {
    const h = await diag({ respond: (_a, p) => ({ ...diagReply(p), inPlayMode: true, written: action === "set" }) });
    const got = await h.run(action === "set" ? { action, value: "1" } : {});
    h.count(1);
    expect(got).toEqual({ isError: false, text: action === "get" ? `ok: ${fullName} = 0 (untrusted game data)` : writeOk(h.params(), "0", "1") });
  });
  it("reads the recorded spike reply unchanged, then its flags in a complete diag reply", async () => {
    const { reply } = JSON.parse(`{${readFileSync(new URL("../fixtures/173-real-handler-reply.json", import.meta.url), "utf8")}}`);
    let complete = false;
    const h = await diag({ respond: (_a, p) => complete ? { ...diagReply(p), inPlayMode: reply.inPlayMode, written: reply.editorGameMode } : reply });
    expect(await h.run()).toEqual(refused("unexpected reply from the handler"));
    complete = true;
    expect(await h.run()).toEqual({ text: `ok: ${fullName} = 0 (untrusted game data)`, isError: false });
    h.count(2);
  });
  it.each(["message", "unexpected field", "error"])("withholds the token in %s", async (where) => {
    const h = await diag({ respond: (_a, p) => {
      if (where === "error") throw new Error(`bad: ${p.token}`);
      return { ...diagReply(p), [where]: p.token };
    } });
    expect(await h.run()).toEqual(refused("reply withheld: it held the session token"));
    h.count(1);
  });
  it.each(["get", "set", "toggle"])("distinguishes failure before and after sending %s", async (action) => {
    let written = false;
    const h = await diag({ call: async (_a, _p, o) => {
      if (written) o.onSend?.();
      throw new Error("connection closed");
    } });
    const args = action === "set" ? { action, value: "1" } : { action };
    expect(await h.run(args)).toEqual(refused("refused: the Workbench on this port is no longer the owned one (connection closed); nothing was sent"));
    written = true;
    const got = await h.run(args);
    h.count(2);
    expect(got).toEqual(refused(noReply(action, h.params().receipt, "connection closed")));
  });
});

describe("with the real client", () => {
  const frame = (text: string) => {
    const bytes = Buffer.from(text, "utf8");
    const length = Buffer.alloc(4);
    length.writeInt32LE(bytes.length);
    return Buffer.concat([length, bytes]);
  };

  async function netApi(respond: (params: Params) => unknown) {
    const requests: Params[] = [];
    const server: Server = createServer({ allowHalfOpen: true }, (socket) => {
      const chunks: Buffer[] = [];
      socket.on("data", (c) => chunks.push(c));
      socket.on("end", () => {
        const all = Buffer.concat(chunks).toString("utf8");
        const params = JSON.parse(all.slice(all.indexOf("{"))) as Params;
        requests.push(params);
        const reply = respond(params);
        if (reply === undefined) socket.end();
        else socket.end(Buffer.concat([frame("Ok"), frame(JSON.stringify(reply))]));
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    closers.push(() => new Promise((done) => server.close(done)));
    return { port: (server.address() as { port: number }).port, requests, server };
  }

  it.skipIf(process.platform !== "win32").each(["replacement", "get", "toggle", "reply"])("checks the connected peer without starting the watcher: %s", async (mode) => {
    const timeout = 500;
    let received = 0;
    let receipt = "";
    let sent = false;
    const expireNoReply = () => {
      if (receipt && sent) vi.advanceTimersByTime(timeout);
    };
    const server = createServer({ allowHalfOpen: true }, socket => {
      const parts: Buffer[] = [];
      socket.on("error", (e: NodeJS.ErrnoException) => { if (e.code !== "ECONNRESET") throw e; });
      socket.on("data", b => { received += b.length; parts.push(b); });
      socket.on("end", () => {
        if (!received) return socket.end();
        const wire = Buffer.concat(parts).toString();
        const p = JSON.parse(wire.slice(wire.indexOf("{")));
        receipt = p.receipt;
        if (mode === "reply") socket.end(Buffer.concat([frame("Ok"), frame(JSON.stringify({ ...diagReply(p), note: "diag-log-sentinel" }))]));
        else expireNoReply();
      });
      closers.push(async () => { socket.destroy(); });
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    const port = (server.address() as { port: number }).port;
    const f = fixture();
    f.config.autoWatch = true;
    const client = new WorkbenchClient("127.0.0.1", port, f.config);
    client.ownerProbe.root = f.base;
    writeInstance(pidInstanceFile(f.base, 70), { kind: "workbench", name: "test", pid: 70, created: 7000, startedAt: 7000,
      exe: "wb.exe", port, ownerPid: process.pid, ownerCreated: ownCreated(), ownerStartedAt: 1000 });
    client.holdRun = async () => ({ check: async () => mode === "replacement" ? "PID 71 serves this connection, not PID 70" : undefined, release: () => {} });
    const native = client.closeSocket;
    client.closeSocket = (p, b, _ms, limit, verify, authorize, script, opts) =>
      native(p, b, timeout, limit, verify, authorize, script, mode === "get" || mode === "toggle" ? {
        ...opts,
        onSent: () => {
          opts?.onSent?.();
          sent = true;
          expireNoReply();
        },
      } : opts);
    const send = vi.spyOn(client, "callPinned");
    const h = await harness({ client }, f);
    const proto = WorkbenchClient.prototype;
    const probe = proto as unknown as { runWatchCheck(): Promise<unknown>; dialogReport(): Promise<{text:string}>; crashNote(): Promise<string> };
    const watch = vi.spyOn(probe, "runWatchCheck").mockResolvedValue({});
    const spawn = vi.spyOn(watchdog, "startWatcher").mockImplementation(() => 0);
    const dialog = vi.spyOn(probe, "dialogReport").mockResolvedValue({ text: "modal dialog" });
    const crash = vi.spyOn(probe, "crashNote").mockResolvedValue("");
    const own = vi.spyOn(proto, "ownRun").mockResolvedValue({ run: { pid: 70, created: 7000, cmd: "" } });
    const processes = vi.spyOn(preflightProbe, "processes").mockResolvedValue([]);
    try {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const action = mode === "toggle" ? "toggle" : "get";
      const got = await h.run("wb_diag_menu", { ...getDiag, action });
      if (mode === "replacement") {
        expect(got).toEqual(refused("refused: the Workbench on this port is no longer the owned one (PID 71 serves this connection, not PID 70); nothing was sent"));
        await new Promise<void>((done, reject) => server.close(err => err ? reject(err) : done()));
        expect(received).toBe(0);
      } else if (mode === "reply") {
        expect(got).toEqual({ text: `ok: ${fullName} = 0 (untrusted game data)`, isError: false });
        expect(output.some(line => line.includes("diag-log-sentinel"))).toBe(false);
      } else {
        expect(received).toBeGreaterThan(0);
        expect(got).toEqual(refused(noReply(action, receipt, "the connection timed out or the socket helper ended")));
      }
      expect(calls(send)).toBe(1);
      expect(calls(watch)).toBe(0);
      expect(calls(spawn)).toBe(0);
      expect(calls(dialog)).toBe(0);
      expect(calls(crash)).toBe(0);
      expect(list(f.tokenDir)).toEqual(["<token>.token"]);
    } finally {
      vi.useRealTimers();
      for (const spy of [send, watch, spawn, dialog, crash, own, processes]) spy.mockRestore();
      if (server.listening) server.close();
    }
  });

  it("works end to end and logs no runtime reply", async () => {
    const api = await netApi((p) => ({ ...(live(p.APIFunc, p) as Params), note: p.APIFunc === "EMCP_WB_RuntimeInspect" ? "SENTINEL" : "SENTINEL2" }));
    const client = new WorkbenchClient("127.0.0.1", api.port);
    const h = await harness({ client });
    expect((await h.inspect()).isError).toBe(false);
    expect((await h.bump()).isError).toBe(false);
    expect(api.requests.map((r) => r.APIFunc)).toEqual(["EMCP_WB_RuntimeInspect", "EMCP_WB_RuntimeCall"]);
    await client.call("EMCP_WB_Other");
    const logs = output.filter((line) => line.includes("[enfusion-mcp]"));
    expect(logs.some((l) => l.includes('Workbench response for \\"EMCP_WB_Other\\"'))).toBe(true);
    expect(logs.some((l) => l.includes("Workbench response for") && l.includes("EMCP_WB_Runtime"))).toBe(false);
  });

  it("says not sent when nothing listens", async () => {
    const api = await netApi(() => undefined);
    await new Promise((done) => api.server.close(done));
    const h = await harness({ client: new WorkbenchClient("127.0.0.1", api.port) });
    for (const got of [await h.inspect(), await h.bump()]) {
      expect(got.isError).toBe(true);
      expect(got.text).toMatch(/^not sent: /);
    }
  });

  it("says outcome unknown when the connection ends without a reply, after one request", async () => {
    const api = await netApi(() => undefined);
    const h = await harness({ client: new WorkbenchClient("127.0.0.1", api.port) });
    expect((await h.inspect()).text).toMatch(/^no reply: /);
    expect((await h.bump()).text).toMatch(/^outcome unknown: the call was sent/);
    expect(api.requests.length).toBe(2);
  });
});

describe("session end", () => {
  const leftLines = () => output.filter((l) => l.includes("token file was left")).length;

  it("logs the closing server's file as left and deletes neither", async () => {
    const f = fixture();
    const a = await harness({}, f);
    const b = await harness({}, f);
    await a.inspect();
    await b.inspect();
    const [ta, tb] = tokens.slice(-2);
    const before = leftLines();
    await a.server.close();
    expect(leftLines() - before).toBe(1);
    expect([hasFile(f, ta), hasFile(f, tb)]).toEqual([true, true]);
  });

  async function http() {
    const f = fixture();
    process.env.ENFUSION_RUNTIME_ALLOWLIST = f.allowFile;
    const tokenDir = tempDir();
    const server = await startHttpServer({
      port: 0,
      tokenDir,
      createServer: () => {
        const mcp = new McpServer({ name: "t", version: "0" });
        const client = { ...QUIET, port: 5999, call: async (a: string, p: Params, o: WorkbenchCallOptions) => (o.onSend?.(), live(a, p)) };
        registerRuntimeTools(mcp, f.config, client as unknown as WorkbenchClient, {
          profileRoot: () => f.profileRoot,
          newToken,
          ownership: async () => ({ state: "owned" }),
        });
        return mcp;
      },
    });
    closers.push(() => server.close());
    const bearer = readFileSync(join(tokenDir, "http-token"), "utf-8");
    const raw = (options: Parameters<typeof send>[2]) => send(server.port, bearer, options);
    const session = async () => {
      const id = (await raw({})).headers["mcp-session-id"] as string;
      const body = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "runtime_inspect", arguments: { entityName: "RT1_Target" } } });
      expect(redact((await raw({ body, headers: { "mcp-session-id": id } })).body)).toContain("untrusted game data");
      await vi.waitFor(() => expect(server.sessions.get(id)!.open).toBe(0));
      return { id, token: tokens.at(-1)! };
    };
    return { f, server, raw, session };
  }

  it("refuses unexpected keys in the body of an HTTP request", async () => {
    const { f, raw, session } = await http();
    const { id, token } = await session();
    const before = snapshot(f.base);
    for (const [args, expected] of [
      ['{"entityName":"RT1_Target","__proto__":1}', "arguments: unexpected key"],
      [`{"entityName":"RT1_Target","${token}":1}`, "arguments: unexpected key"],
      ['{"entityName":"RT1_Target","constructor":1}', "arguments: unexpected key"],
    ]) {
      const body = `{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"runtime_inspect","arguments":${args}}}`;
      const reply = redact((await raw({ body, headers: { "mcp-session-id": id } })).body);
      expect(reply).toContain(expected);
      expect(reply).not.toContain("<token>");
      expect(reply).not.toContain("untrusted game data");
    }
    expect(snapshot(f.base)).toEqual(before);
  });

  it("logs the file as left on an HTTP DELETE", async () => {
    const { f, raw, session } = await http();
    const a = await session();
    const b = await session();
    expect(list(f.tokenDir)).toHaveLength(2);
    const before = leftLines();
    expect((await raw({ method: "DELETE", headers: { "mcp-session-id": a.id } })).status).toBe(200);
    await vi.waitFor(() => expect(leftLines() - before).toBe(1));
    expect([hasFile(f, a.token), hasFile(f, b.token)]).toEqual([true, true]);
  });

  it("logs the file as left on HTTP idle expiry", async () => {
    const { f, server, session } = await http();
    const a = await session();
    const b = await session();
    server.sessions.get(b.id)!.lastSeen += SESSION_IDLE_MS;
    const before = leftLines();
    await server.sweep(server.sessions.get(a.id)!.lastSeen + SESSION_IDLE_MS);
    expect(server.sessions.has(a.id)).toBe(false);
    await vi.waitFor(() => expect(leftLines() - before).toBe(1));
    expect([hasFile(f, a.token), hasFile(f, b.token)]).toEqual([true, true]);
  });
});

describe("the token", () => {
  it("is in no log line and no reply", () => {
    expect(tokens.length).toBeGreaterThan(20);
    expect(output.length).toBeGreaterThan(100);
    const all = output.join("\n");
    expect(tokens.filter((t) => all.includes(t)).length).toBe(0);
  });
});
