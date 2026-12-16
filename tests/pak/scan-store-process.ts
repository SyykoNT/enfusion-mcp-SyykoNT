import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { scanPool, startScanWorker } from "../../src/pak/scan-pool.js";
import { registerPakSearchText } from "../../src/tools/pak-search-text.js";
import { Worker } from "node:worker_threads";

const { config, gate, home, result, role, stale } = JSON.parse(process.argv[2]);
if (homedir() !== home || process.env.HOME !== home || process.env.USERPROFILE !== home) throw Error("Expected a disposable store home");
const tsx = JSON.stringify(createRequire(import.meta.url).resolve("tsx/esm/api"));
const entry = JSON.stringify(new URL("../../src/pak/scan-worker.ts", import.meta.url).href);
const heldEntry = JSON.stringify(new URL("../../src/utils/held-files.ts", import.meta.url).href);

(scanPool as unknown as { start: typeof startScanWorker }).start = () => new Worker(`
  const { existsSync, writeFileSync: write, readFileSync: read, openSync: open } = require("node:fs");
  const fs = require("node:fs");
  const { join } = require("node:path");
  const mark = (name) => join(${JSON.stringify(gate)}, name);
  const first = ${role === "first"};
  const store = join(${JSON.stringify(home)}, ".enfusion-mcp", "pak-text");
  const beforeText = (path) => {
    const lock = path.replace(/\\.text$/, ".lock");
    write(mark(first ? "first.lock" : "second.lock"), read(lock, "utf8"));
    if (!first) return;
    write(mark("first.paused"), "");
    const stop = Date.now() + 30000;
    while (!existsSync(mark("release"))) {
      if (Date.now() > stop) throw Error("lock barrier timed out");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  };
  fs.readFileSync = (file, ...args) => {
    const bytes = read(file, ...args);
    if (!first && String(file).endsWith(".lock") && !existsSync(mark("second.wait"))) write(mark("second.wait"), "");
    return bytes;
  };
  if (process.platform !== "win32") fs.openSync = (file, ...args) => {
    if (String(file).endsWith(".text") && args[0] === "wx") beforeText(file);
    return open(file, ...args);
  };
  if (${stale && role === "second"}) {
    const now = Date.now;
    Date.now = () => now() + 125000;
  }
  require("node:module").syncBuiltinESMExports();
  const { import: load } = require(${tsx}).register({ namespace: "held-store-test" });
  const here = ${JSON.stringify(import.meta.url)};
  load(${heldEntry}, here).then(({ heldSeam }) => {
    heldSeam.before = ({ op, name }) => {
      if (op === "stage" && name.endsWith(".text")) beforeText(join(store, name));
    };
    return load(${entry}, here);
  })
    .catch((e) => { console.error(e); process.exit(1); });
`, { eval: true });

let call!: (args: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>;
registerPakSearchText({ registerTool: (_n: string, _d: unknown, h: typeof call) => { call = h; } } as unknown as McpServer, config);
try {
  const r = await call({ stack: "Loose", addons: ["Packed"], query: "FindMe" });
  writeFileSync(result, JSON.stringify({ text: r.content[0].text, isError: r.isError }));
} finally { await scanPool.close(); }
