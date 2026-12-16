import { expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { startHttpServer } from "../../src/http/server.js";
import { measure, run } from "./scan-latency-client.js";

const plan = { a: { args: {}, completeLayers: 1 }, probe: { args: {}, expect: "IEntity" }, gapMs: 100, deadlineMs: 3000 };
const header = (n: number) => `pak_search_text in fixture (${n} of 1 layers, 0.1 MB searched; text 0.1 s: 0 store, 1 built, 0 fresh; match 0.1 s)`;
const complete = { text: header(1) };
const partial = { text: `${header(0)}\npartial: true\nstill building: fixture` };
const good = { text: "## IEntity\nDefined in: fixture" };
const bad = { text: 'No classes found matching "IEntity".' };
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function scripted(
  main: () => Promise<{ text: string }>,
  probe: () => Promise<{ text: string; isError?: boolean }>,
  options: Partial<typeof plan> = {},
) {
  vi.useFakeTimers();
  try {
    const result = measure({ ...plan, ...options }, main, probe);
    await vi.runAllTimersAsync();
    return await result;
  } finally { vi.useRealTimers(); }
}

it("keeps sampling after a retry and gives no credit to a probe spanning the gap", async () => {
  let request = 0;
  let probe = 0;
  const r = await scripted(
    async () => { if (request++ === 0) { await wait(10); return partial; } await wait(140); return complete; },
    async () => {
      if (probe++ === 0) { await wait(115); return bad; }
      return good;
    },
  );
  expect(r.hard).toBeNull();
  expect(r.requests).toHaveLength(2);
  expect(r.probes[0]).toMatchObject({ inWindow: false, issue: "wrong class" });
  expect(r.probes[0].send).toBeLessThanOrEqual(r.requests[0].reply);
  expect(r.probes[0].reply).toBeGreaterThan(r.requests[1].send);
  expect(r.probes.filter((p) => p.inWindow && p.send >= r.requests[1].send).length).toBeGreaterThanOrEqual(20);
});

it("fails with fewer than twenty entirely in-window probes", async () => {
  const r = await scripted(async () => { await wait(12); return complete; }, async () => good);
  expect(r.hard).toMatch(/fewer than 20/);
});

it("fails at the plan deadline rather than a fixed timeout", async () => {
  const r = await scripted(async () => { await wait(125); return complete; }, async () => good, { deadlineMs: 100 });
  expect(r.hard).toMatch(/deadline passed/);
});

it.each([
  ["wrong payload", 1, async () => ({ text: "invalid reply even though 20 samples fit" }), "wrong class"],
  ["tool error among good probes", 40, async () => ({ ...good, isError: true }), "tool error"],
  ["wrong class among good probes", 40, async () => bad, "wrong class"],
  ["slow probe among good probes", 40, async () => { await wait(1000); return good; }, "probe took at least 1 s"],
] as const)("rejects %s inside one outstanding request", async (_name, index, offend, issue) => {
  let i = 0;
  const r = await scripted(async () => { await wait(1300); return complete; }, async () => ++i === index ? offend() : good);
  expect(r.probes.filter((p) => p.inWindow && !p.issue).length).toBeGreaterThanOrEqual(20);
  expect(r.probes.filter((p) => p.inWindow && p.issue).map((p) => p.issue)).toEqual([issue]);
  expect(r.hard).toBe(`bad in-window probe: ${issue}`);
});

it.each(["retry with a spanning probe", "wrong payload", "few probes", "deadline", "tool error", "wrong class", "slow probe"])(
  "checks %s through a scripted HTTP server",
  async (caseName) => {
    const tokenDir = mkdtempSync(join(tmpdir(), "emcp-probe-script-"));
    let heavy = 0, probes = 0;
    const retry = caseName === "retry with a spanning probe";
    const deadline = caseName === "deadline";
    const slow = caseName === "slow probe";
    const server = await startHttpServer({
      tokenDir, port: 0,
      createServer: () => {
        const s = new McpServer({ name: "probe fixture", version: "0" });
        s.registerTool("pak_search_text", {}, async () => {
          const first = ++heavy === 1;
          const r = retry && first ? partial : complete;
          await wait(retry && first ? 100 : caseName === "few probes" ? 8 : slow ? 2100 : 850);
          return { content: [{ type: "text", text: r.text }] };
        });
        s.registerTool("api_search", {}, async () => {
          const i = ++probes;
          if (retry && i === 2) await wait(280);
          if (slow && i === 8) await wait(1020);
          const text = caseName === "wrong payload" && i === 8 ? "wrong content" :
            (caseName === "wrong class" && i === 8) || (retry && i === 2) ? bad.text : good.text;
          return { content: [{ type: "text", text }], isError: caseName === "tool error" && i === 8 };
        });
        return s;
      },
    });
    try {
      const r = await run({ ...plan, port: server.port, token: readFileSync(join(tokenDir, "http-token"), "utf8"),
        deadlineMs: deadline ? 200 : 3500 });
      if (retry) {
        expect(r.requests).toHaveLength(2);
        expect(r.probes[0]).toMatchObject({ inWindow: false, issue: "wrong class" });
        expect(r.probes[0].reply).toBeGreaterThan(r.requests[1].send);
        expect(r.hard).toBeNull();
      } else {
        const expected = {
          "wrong payload": /bad in-window probe: wrong class/,
          "few probes": /fewer than 20/,
          deadline: /timed out|aborted|deadline/i,
          "tool error": /bad in-window probe: tool error/,
          "wrong class": /bad in-window probe: wrong class/,
          "slow probe": /bad in-window probe: probe took at least 1 s/,
        };
        expect(r.hard).toMatch(expected[caseName as keyof typeof expected]);
        if (caseName !== "few probes" && !deadline) expect(r.probes.filter((p) => p.inWindow && !p.issue).length).toBeGreaterThanOrEqual(20);
      }
    } finally {
      await server.close();
      rmSync(tokenDir, { recursive: true, force: true });
    }
  },
);
