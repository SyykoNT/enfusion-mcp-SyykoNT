import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import type { Config } from "../../src/config.js";

const { WorkbenchClient } = await import("../../src/workbench/client.js");
const { processInfo } = await import("../../src/utils/process.js");

const win = process.platform === "win32";
const servers: ChildProcess[] = [];
const SERVER = `
const s = (v) => { const b = Buffer.from(v); const n = Buffer.alloc(4); n.writeUInt32LE(b.length); return Buffer.concat([n, b]); };
require("node:net").createServer((c) => {
  c.on("error", () => {});
  let got = 0;
  c.on("data", (d) => { got += d.length; });
  c.on("end", () => { console.log("got " + got); c.end(Buffer.concat([s("Ok"), s("{}")])); });
}).listen(0, "127.0.0.1", function () { console.log("port " + this.address().port); });
setTimeout(() => process.exit(), 120000);
`;

async function server() {
  const child = spawn(process.execPath, ["-e", SERVER], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  servers.push(child);
  let out = "";
  child.stdout!.on("data", (d) => (out += String(d)));
  while (!/port \d+/.test(out)) await new Promise((r) => setTimeout(r, 50));
  return { pid: child.pid!, port: Number(/port (\d+)/.exec(out)![1]), said: () => out };
}

let a: Awaited<ReturnType<typeof server>>;
let b: Awaited<ReturnType<typeof server>>;
beforeAll(async () => {
  if (win) [a, b] = [await server(), await server()];
}, 30_000);
afterAll(() => servers.forEach((c) => c.kill()));

const client = (port: number) => new WorkbenchClient("127.0.0.1", port, { workbenchPort: port, workbenchHost: "127.0.0.1" } as Config);
const run = (pid: number) => ({ pid, created: processInfo(pid)!.created });
const outcome = (p: Promise<void>) => p.then(() => "answered", (e: Error & { notBound?: boolean }) => `${e.notBound ? "not bound: " : ""}${e.message}`);

describe.skipIf(!win)("the ready ping", { timeout: 120_000 }, () => {
  it("is answered by the run that serves the connection", async () => {
    expect(await outcome(client(a.port).pingRun(run(a.pid)))).toBe("answered");
    expect(a.said()).toMatch(/got [1-9]/);
  });

  it("refuses a listener that changed since the ownership read, with nothing written to it", async () => {
    expect(await outcome(client(b.port).pingRun(run(a.pid)))).toBe(`not bound: the ping was not shown to come from PID ${a.pid}: PID ${b.pid} serves this connection, not PID ${a.pid}`);
    await new Promise((r) => setTimeout(r, 300));
    expect(b.said()).not.toMatch(/got [1-9]/);
  });

  it("refuses a run that cannot be held", async () => {
    expect(await outcome(client(a.port).pingRun({ pid: a.pid, created: 1 }))).toBe(`not bound: the ping was not shown to come from PID ${a.pid}: that process could not be held`);
  });
});
