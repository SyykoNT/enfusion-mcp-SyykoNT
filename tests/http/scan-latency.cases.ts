import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { join, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { promisify } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startHttpServer } from "../../src/http/server.js";
import { registerPakSearchText } from "../../src/tools/pak-search-text.js";
import { registerApiSearch } from "../../src/tools/api-search.js";
import { SearchEngine } from "../../src/index/search-engine.js";
import { scanPool, startScanWorker } from "../../src/pak/scan-pool.js";
import * as layerReader from "../../src/pak/text-store.js";
import { buildScanFixture } from "../fixtures/scan-fixture.js";
import { runReplies, SCENARIOS, semantic } from "../fixtures/scan-replies.js";
import { workerLog } from "../pak/scan-helpers.js";
import { tempHome, assertStoreInTempHome } from "../pak/store-home.js";
import type { measure, Plan } from "./scan-latency-client.js";
import { classify } from "../tools/pak-search-complete.js";

vi.mock("../../src/config.js", async (orig) => (await import("../pak/store-home.js")).withTempHome(await orig()));

const tree = resolve(__dirname, "..", "..");
const golden = JSON.parse(readFileSync(join(tree, "tests", "fixtures", "golden", "pak-text-replies.json"), "utf-8"));
const fx = buildScanFixture();
const engine = new SearchEngine(join(tree, "data"));
let server: Awaited<ReturnType<typeof startHttpServer>>;
let token: string;
const store = () => join(tempHome(), "pak-text");
beforeAll(async () => {
  await assertStoreInTempHome();
  server = await startHttpServer({
    port: 0,
    tokenDir: fx.profile,
    createServer: () => {
      const s = new McpServer({ name: "latency", version: "0" });
      registerPakSearchText(s, fx.config);
      registerApiSearch(s, engine);
      return s;
    },
  });
  token = readFileSync(join(fx.profile, "http-token"), "utf-8");
});
afterAll(async () => {
  try {
    await server?.close();
    await scanPool.close();
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
    if (tempHome()) rmSync(tempHome(), { recursive: true, force: true });
  }
});

it("answers warm API probes during a cold installed text scan without changing the final reply", async () => {
  const job = vi.spyOn(scanPool, "run");
  expect(existsSync(store())).toBe(false);
  const { args, layers } = SCENARIOS[0];
  const plan: Plan = { port: server.port, token, a: { args, completeLayers: layers }, deadlineMs: 120_000, probe: { args: { query: "IEntity", type: "class" }, expect: "IEntity" } };
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", join(__dirname, "scan-latency-client.ts"), JSON.stringify(plan)], { cwd: tree, timeout: 130_000 });
  const r: Awaited<ReturnType<typeof measure>> = JSON.parse(stdout);
  expect(r.hard).toBeNull();
  const inWindow = r.probes.filter((p) => p.inWindow);
  console.log(`In-window probe times (ms): ${inWindow.map((p) => (p.reply - p.send).toFixed(1)).join(", ")}`);
  expect(inWindow.length).toBeGreaterThanOrEqual(20);
  expect(inWindow.every((p) => !p.issue && p.reply - p.send < 1000)).toBe(true);
  expect(semantic(r.aReply)).toBe(golden["installed cold"].text);
  const { builds } = await workerLog();
  const names = readdirSync(store());
  expect(job.mock.calls.filter(([name]) => name === "layerText").map(([, args]) => args))
    .toEqual(expect.arrayContaining([fx.base, fx.addon].map((root) => expect.objectContaining({
      layer: expect.objectContaining({ root }), dir: store(), home: tempHome(),
    }))));
  expect(names.filter((n) => n.endsWith(".offsets")), `${r.aReply}\nStore: ${store()} ${names.join(", ")}\nTrace: ${JSON.stringify([...builds])}\nJobs: ${JSON.stringify(job.mock.calls)}`).toHaveLength(layers);
  for (const root of [fx.base, fx.addon]) expect(builds.get(`layerText.built|${root}`)).toBe(1);
}, 150_000);

it("matches all the baseline text scenarios over HTTP", async () => {
  const c = new Client({ name: "golden", version: "0" });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  try {
    await c.connect(transport);
    expect(await runReplies(async (tool, args) => {
      const r = await c.callTool({ name: tool, arguments: args });
      if (!Array.isArray(r.content)) throw new Error("no reply content");
      return { text: r.content.map((x) => x.type === "text" ? x.text : "").join("\n"), isError: !!r.isError };
    })).toEqual(golden);
  } finally {
    await c.close();
  }
}, 150_000);

it("shares one cold packed build across two HTTP sessions while the worker is held", async () => {
  await scanPool.close();
  rmSync(store(), { recursive: true, force: true });
  const gate = new Int32Array(new SharedArrayBuffer(8));
  const root = fx.addon;
  const tsx = createRequire(import.meta.url).resolve("tsx/esm/api");
  const url = (p: string) => JSON.stringify(new URL(p, import.meta.url).href);
  const code = `
    const { workerData: gate, parentPort } = require("node:worker_threads");
    const tsx = require(${JSON.stringify(tsx)});
    const here = ${JSON.stringify(import.meta.url)};
    const on = parentPort.on.bind(parentPort);
    parentPort.on = (event, callback) => on(event, event === "message" ? (m) => {
        if (!m.ack && m.job === "layerText" && m.args.layer.root === ${JSON.stringify(root)}) {
          Atomics.store(gate, 0, 1);
          Atomics.notify(gate, 0);
          if (Atomics.wait(gate, 1, 0, 15000) === "timed-out") throw Error("caller barrier timed out");
        }
        return callback(m);
      } : callback);
    tsx.tsImport(${url("../../src/pak/scan-worker.ts")}, here)
      .catch((e) => { console.error(e); process.exit(1); });
  `;
  const starts = vi.spyOn(scanPool as unknown as { start: typeof startScanWorker }, "start")
    .mockImplementationOnce(() => new Worker(code, { eval: true, workerData: gate }));
  const jobs = vi.spyOn(scanPool, "run");
  const reached = vi.spyOn(layerReader, "layerText");
  const clients = ["first", "second"].map((name) => new Client({ name, version: "0" }));
  const connect = (c: Client) => c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  const open = () => { Atomics.store(gate, 1, 1); Atomics.notify(gate, 1); };
  const { args, layers } = SCENARIOS[0];
  try {
    await Promise.all(clients.map(connect));
    const calls = clients.map((c) => c.callTool({ name: "pak_search_text", arguments: args }));
    const replies = Promise.all(calls);
    void replies.catch(() => {});
    await vi.waitFor(() => {
      expect(Atomics.load(gate, 0)).toBe(1);
      expect(reached.mock.calls.filter(([layer]) => layer.root === root)).toHaveLength(2);
    }, 12_000);
    const dispatches = jobs.mock.calls.filter(([name, a]) => name === "layerText" && (a as { layer: { root: string } }).layer.root === root).length;
    open();
    for (const r of await replies) {
      expect(Array.isArray(r.content)).toBe(true);
      const text = (r.content as { text: string }[]).map((c) => c.text).join("\n");
      expect(classify({ text, isError: !!r.isError }, layers)).toEqual({ kind: "complete" });
      expect(semantic(text)).toBe(golden["installed cold"].text);
    }
    const buildCount = (await workerLog()).builds.get(`layerText.built|${root}`);
    expect(dispatches).toBe(1);
    expect(buildCount).toBe(1);
    expect(readdirSync(store()).filter((n) => n.endsWith(".offsets"))).toHaveLength(layers);
    console.log(`Shared packed layer: ${dispatches} job, ${buildCount} write; both replies complete`);
  } finally {
    open();
    reached.mockRestore();
    jobs.mockRestore();
    starts.mockRestore();
    await Promise.all(clients.map((c) => c.close()));
  }
}, 60_000);
