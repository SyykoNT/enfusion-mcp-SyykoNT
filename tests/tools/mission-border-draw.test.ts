import * as fs from "node:fs";
import { request, Server } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Config } from "../../src/config.js";
import { registerMissionBorder } from "../../src/tools/mission-border.js";
import { CRF_MARKER } from "../../src/utils/coalition-paths.js";
import { rmSync } from "../helpers/rm-tree.js";

const writes = vi.hoisted(() => [] as string[]);
vi.mock("node:fs", async (orig) => {
  const actual = await orig<typeof import("node:fs")>();
  const record = (key: string, f: Function) => (...args: unknown[]) => {
    writes.push(key);
    return Reflect.apply(f, undefined, args);
  };
  const wrap = (fs: object) => Object.fromEntries(Object.entries(fs).flatMap(([key, f]) =>
    typeof f === "function" && /^(appendFile|chmod|copyFile|cp|link|mkdir|rename|rm|rmdir|symlink|truncate|unlink|write)/.test(key)
      ? [[key, record(key, f)]] : []));
  const open: typeof actual.openSync = (file, flags, mode) => {
    if (flags !== "r") writes.push("openSync");
    return actual.openSync(file, flags, mode);
  };
  return { ...actual, ...wrap(actual), openSync: open, promises: { ...actual.promises, ...wrap(actual.promises) } };
});
vi.mock("../../src/utils/coalition-paths.js", async (orig) => ({
  ...await orig<typeof import("../../src/utils/coalition-paths.js")>(),
  guideProjectsDir: () => join(root, "no-guide"),
}));

const world = "Worlds/Test/Border.ent";
const shape = fs.readFileSync(new URL("../fixtures/border/shape.layer", import.meta.url), "utf8");
const points = [[100, 100], [100, 800], [400, 1200], [1000, 900], [1200, 300], [700, 150]];
const exact = (pts: number[][]) => pts.map((p) => p.map(String));
const malicious = "<img src=x onerror=alert(1)></script>";
const partial = "draft (fewer than 3 corners)";
type Open = { session: string; url: string; corners: string[][]; status: string };
let root: string, client: Client, browser: Browser | undefined;
const listeners: Server[] = [];
const active = new Map<string, URL>();
const contexts: Awaited<ReturnType<Browser["newContext"]>>[] = [];
function write(path: string, contents: string) {
  const file = join(root, "CRF", path);
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}
beforeEach(async () => {
  root = fs.mkdtempSync(join(tmpdir(), "border-draw-"));
  write(CRF_MARKER, "");
  write(world, "SubScene {\n}\n");
  write("Worlds/Test/Border_Layers/sub/Border.LAYER", shape + `
GenericEntity Rotated {
 angleY 45
 {
  COA_StaticSpawnPoint "${malicious}" {
   coords 10 0 20
  }
 }
}
GenericEntity Parent {
 coords 10 0 20
 {
  COA_StaticSpawnPoint Spawn {
   coords 100 0 200
  }
 }
}
`);
  const server = new McpServer({ name: "border-draw-test", version: "1" });
  registerMissionBorder(server, { projectPath: root, defaultMod: "CRF" } as Config);
  const listen = Server.prototype.listen;
  vi.spyOn(Server.prototype, "listen").mockImplementation(function (this: Server, ...args: unknown[]) {
    if (args[0] === 0 && args[1] === "127.0.0.1") listeners.push(this);
    return Reflect.apply(listen, this, args);
  });
  client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  writes.length = 0;
});
afterEach(async () => {
  vi.useRealTimers();
  try {
    await Promise.all(contexts.splice(0).map((c) => c.close()));
    const closed = await Promise.allSettled([...active].map(async ([session, url]) => {
      await tool({ session, close: true });
      await refused(url);
    }));
    for (const result of closed) if (result.status === "rejected") throw result.reason;
  } finally {
    await Promise.all(listeners.splice(0).filter((server) => server.listening).map((server) =>
      new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); })));
    active.clear();
    await client.close();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  }
});
afterAll(async () => { await browser?.close(); });

async function tool(args: Record<string, unknown>) {
  const r = await client.callTool({ name: "mission_border", arguments: { action: "draw", format: "json", ...args } });
  return { data: JSON.parse((r.content as { text: string }[])[0].text), isError: r.isError };
}
async function open(args: Record<string, unknown> = {}): Promise<Open> {
  const { data, isError } = await tool({ mapSize: [4000, 2000], ...args });
  if (!isError && typeof data.url === "string") active.set(data.session, new URL(data.url));
  expect(isError, data.errors?.join("; ")).toBe(false);
  return data;
}
async function refused(url: URL) {
  const code = await new Promise<string>((resolve, reject) => {
    const socket = connect(Number(url.port), "127.0.0.1");
    socket.once("error", (err: NodeJS.ErrnoException) => resolve(err.code!));
    socket.once("connect", () => { socket.destroy(); reject(new Error("Listener still accepts connections")); });
  });
  expect(code).toBe("ECONNREFUSED");
  console.log("Port probe refused:", url.port, code);
}
type Options = { method?: string; headers?: Record<string, string>; path?: string; body?: string; chunked?: boolean };
function http(url: string, sub = "data", options: Options = {}) {
  return new Promise<{ code: number; headers: Record<string, string | string[] | undefined>; body: any }>((resolve, reject) => {
    const target = new URL(url);
    const req = request(target, { method: options.method, path: options.path ?? target.pathname + sub, agent: false,
      headers: { ...options.headers, ...(options.chunked ? { "Transfer-Encoding": "chunked" } :
        options.body !== undefined ? { "Content-Length": String(Buffer.byteLength(options.body)) } : {}) } }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (chunk: string) => { text += chunk; });
      res.once("end", () => resolve({ code: res.statusCode!, headers: res.headers,
        body: res.headers["content-type"]?.startsWith("application/json") ? JSON.parse(text) : text }));
      res.once("error", reject);
    });
    req.once("error", reject);
    req.end(options.body);
  });
}
const post = (url: string, body: string, extra: Options = {}) => http(url, "corners", {
  method: "POST", headers: { Origin: new URL(url).origin, "Content-Type": "application/json" }, body, ...extra,
});
const read = async (s: Open) => (await tool({ session: s.session })).data;

it("W1 and W2: binds only IPv4 loopback and returns frame, key points and the saved border", async () => {
  const s = await open({ world });
  const addr = listeners[0].address();
  const url = new URL(s.url);
  expect(addr).toEqual({ address: "127.0.0.1", family: "IPv4", port: Number(url.port) });
  expect(url.hostname).toBe("127.0.0.1");
  expect(url.pathname === `/${s.session}/` && /^[a-f0-9]{32}$/.test(s.session)).toBe(true);
  const { body, code } = await http(s.url);
  expect(code).toBe(200);
  expect(body.mapSize).toEqual(["4000", "2000"]);
  expect(body.corners).toEqual(exact(points));
  expect(body.keyPoints).toEqual([
    { label: malicious, position: null }, { label: "Spawn", position: ["110", "220"] },
  ]);
});

it("W3: valid edits return identical corners through the page and MCP with only R1 incomplete", async () => {
  const s = await open();
  const reply = await post(s.url, JSON.stringify(points));
  expect(reply.code).toBe(200);
  for (const data of [reply.body, await read(s)]) {
    expect(data.corners).toEqual(exact(points));
    expect(data.status).toBe("incomplete");
    expect(data.rules.map((r: { status: string }) => r.status)).toEqual(["incomplete", ...Array(6).fill("pass")]);
  }
});

it("W4 and D3: full session holds drafts of zero through two corners and performs no disk writes", async () => {
  const s = await open({ world });
  const layer = join(root, "CRF/Worlds/Test/Border_Layers/sub/Border.LAYER");
  const original = fs.readFileSync(layer);
  expect((await http(s.url, "")).code).toBe(200);
  expect((await http(s.url)).code).toBe(200);
  for (let count = 0; count < 3; count++) {
    const corners = points.slice(0, count);
    const reply = await post(s.url, JSON.stringify(corners));
    expect(reply.code).toBe(200);
    for (const data of [reply.body, await read(s)]) {
      expect(data).toMatchObject({ corners: exact(corners), status: partial });
      expect(data).not.toHaveProperty("rules");
    }
  }
  const { data } = await tool({ session: s.session, close: true });
  expect(data.closed).toBe(true);
  expect(fs.readFileSync(layer)).toEqual(original);
  expect(writes).toEqual([]);
});

it("W5: rejects NaN, too many pairs and both declared and streamed oversized bodies without changing state", async () => {
  const s = await open({ points });
  const check = async (reply: Awaited<ReturnType<typeof http>>, code: number, reason: string) => {
    expect(reply).toMatchObject({ code, body: { error: expect.stringContaining(reason) } });
    expect(await read(s)).toMatchObject({ corners: exact(points), status: "incomplete" });
  };
  await check(await post(s.url, "[[NaN,1]]"), 400, "JSON");
  await check(await post(s.url, '[["NaN",1]]'), 400, "decimal");
  await check(await post(s.url, JSON.stringify(Array.from({ length: 1025 }, () => [1, 2]))), 400, "1024");
  const body = " ".repeat(70 * 1024);
  await check(await post(s.url, body), 413, "64 KiB");
  await check(await post(s.url, body, { chunked: true }), 413, "64 KiB");
});

it("W6: refuses wrong token and Host, wrong and absent Origin, and disallowed method without mutation", async () => {
  const s = await open({ points });
  const cases: [number, () => ReturnType<typeof http>][] = [
    [404, () => http(s.url, "", { path: `/${"0".repeat(32)}/data` })],
    [403, () => http(s.url, "", { headers: { Host: `evil.example:${new URL(s.url).port}` } })],
    [403, () => post(s.url, "[]", { headers: { Origin: "http://evil.example" } })],
    [403, () => post(s.url, "[]", { headers: {} })],
    [405, () => http(s.url, "corners", { method: "PUT", headers: { Origin: new URL(s.url).origin } })],
  ];
  for (const [code, send] of cases) {
    expect((await send()).code).toBe(code);
    expect(await read(s)).toMatchObject({ corners: exact(points), status: "incomplete" });
  }
});

it("W7: each token reads and edits only its own session", async () => {
  const a = await open(), b = await open({ points });
  expect((await http(a.url)).body.corners).toEqual([]);
  const changed = [[11, 22]];
  expect((await post(a.url, JSON.stringify(changed))).body.corners).toEqual(exact(changed));
  expect((await http(a.url)).body.corners).toEqual(exact(changed));
  expect((await http(b.url)).body.corners).toEqual(exact(points));
  expect((await http(b.url, "", { path: `/${a.session}/data` })).code).toBe(404);
});

it("W8: refuses a fifth session, closes explicitly, and expires after 60 minutes idle", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const [a, b] = await Promise.all(Array.from({ length: 4 }, () => open()));
  const fifth = await tool({ mapSize: 4000 });
  expect(fifth.isError).toBe(true);
  expect(fifth.data.errors.join(" ")).toContain("Four border draft sessions");
  expect((await tool({ session: a.session, close: true })).data.closed).toBe(true);
  await refused(new URL(a.url));
  await vi.advanceTimersByTimeAsync(59 * 60 * 1000);
  expect((await read(b)).status).toBe(partial);
  await vi.advanceTimersByTimeAsync(59 * 60 * 1000);
  expect((await http(b.url)).code).toBe(200);
  await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
  expect((await tool({ session: b.session })).isError).toBe(true);
  await refused(new URL(b.url));
});

it("W9: refuses to start without map size", async () => {
  const r = await tool({});
  expect(r.isError).toBe(true);
  expect(r.data.errors).toContain("draw requires mapSize");
  expect(listeners).toHaveLength(0);
});

async function headless(): Promise<Page> {
  if (!browser) {
    try { browser = await chromium.launch({ headless: true, channel: "msedge" }); }
    catch {
      try { browser = await chromium.launch({ headless: true, channel: "chrome" }); }
      catch { throw new Error("Headless Edge and Chrome could not start; browser gate blocked"); }
    }
    console.log("Installed headless Chromium:", browser.version());
  }
  const context = await browser.newContext({ viewport: { width: 1000, height: 900 }, serviceWorkers: "block" });
  contexts.push(context);
  return context.newPage();
}
async function edit(page: Page, gesture: () => Promise<unknown>) {
  const [res] = await Promise.all([page.waitForResponse((r) => r.request().method() === "POST"), gesture()]);
  expect(res.status()).toBe(200);
  return res.json();
}
async function clickWorld(page: Page, x: number, z: number) {
  const pos = await page.locator("#map").evaluate((map: SVGSVGElement, [x, z]) => {
    const p = new DOMPoint(x, map.viewBox.baseVal.height - z).matrixTransform(map.getScreenCTM()!);
    return { x: p.x, y: p.y };
  }, [x, z]);
  return page.mouse.click(pos.x, pos.y);
}

it("W10: rotated-parent key point is not plotted and hostile name appears only as literal text", async () => {
  const s = await open({ world });
  const page = await headless();
  let dialogs = 0;
  page.on("dialog", (dialog) => { dialogs++; void dialog.dismiss(); });
  await page.goto(s.url);
  await page.locator("#keyList li").first().waitFor();
  expect(await page.locator("#keyList li").allTextContents()).toEqual([
    `${malicious}: position unknown`, "Spawn: 110, 220",
  ]);
  expect(await page.locator("#keys path").count()).toBe(1);
  expect(await page.locator("img").count()).toBe(0);
  expect(dialogs).toBe(0);
});

it("W11: headless add, drag and Delete round-trip through MCP and end at two draft corners", async () => {
  const s = await open();
  const page = await headless();
  await page.goto(s.url);
  await page.waitForFunction((status) => document.querySelector("#status")?.textContent === status, partial);
  expect((await read(s)).corners).toEqual([]);
  for (const [x, z] of [[500, 500], [1000, 1000], [1500, 500]]) {
    const reply = await edit(page, () => clickWorld(page, x, z));
    await page.waitForFunction((count) => document.querySelectorAll("#handles circle").length === count, reply.corners.length);
    expect((await read(s)).corners).toEqual(reply.corners);
    expect(reply.corners.at(-1).map(Number)).toEqual([expect.closeTo(x, -1), expect.closeTo(z, -1)]);
  }
  expect(await page.locator("#rules li").count()).toBe(7);
  await page.locator("#preview").check();
  expect(await page.locator("#shade").getAttribute("d")).not.toBe("");
  const box = (await page.locator("#handles circle").nth(1).boundingBox())!;
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  const moved = await edit(page, async () => {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 30, y - 20, { steps: 3 });
    await page.mouse.up();
  });
  expect(Number(moved.corners[1][0])).toBeGreaterThan(1000);
  expect(Number(moved.corners[1][1])).toBeGreaterThan(1000);
  expect((await read(s)).corners).toEqual(moved.corners);
  await page.waitForFunction((x) => document.querySelectorAll("#handles circle")[1]?.getAttribute("cx") === x, moved.corners[1][0]);
  const deleted = await edit(page, () => page.keyboard.press("Delete"));
  expect(deleted.corners).toEqual([moved.corners[0], moved.corners[2]]);
  expect(await read(s)).toMatchObject({ corners: deleted.corners, status: partial });
  await page.waitForFunction((status) => document.querySelector("#status")?.textContent === status, partial);
  expect(await page.locator("#rules li").count()).toBe(0);
});

it("W12: headless page makes only same-origin requests and page, data and mutation carry security headers", async () => {
  const s = await open({ world });
  const page = await headless();
  const origin = new URL(s.url).origin;
  const requests: string[] = [];
  await page.route("**/*", async (route) => {
    const destination = new URL(route.request().url()).origin;
    requests.push(destination);
    if (destination === origin) await route.continue();
    else await route.abort();
  });
  const dataReply = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith("/data"));
  const html = await page.goto(s.url);
  const data = await dataReply;
  const posted = await post(s.url, "[]");
  expect(requests.length).toBeGreaterThanOrEqual(2);
  expect([...new Set(requests)]).toEqual([origin]);
  for (const headers of [html!.headers(), data.headers(), posted.headers]) {
    expect(headers["content-security-policy"]).toMatch(/^default-src 'none'; script-src 'nonce-([A-Za-z0-9+/=]+)'; style-src 'nonce-\1'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'$/);
    expect(headers["referrer-policy"]).toBe("no-referrer");
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["cache-control"]).toBe("no-store");
  }
});

it("W13: rectangular 4000 by 2000 frame maps corners and centre to world X/Z with north up", async () => {
  const s = await open();
  const page = await headless();
  await page.goto(s.url);
  await page.waitForFunction((status) => document.querySelector("#status")?.textContent === status, partial);
  for (const [x, z] of [[1, 1], [3999, 1], [3999, 1999], [1, 1999], [2000, 1000]]) {
    const reply = await edit(page, () => clickWorld(page, x, z));
    await page.waitForFunction((count) => document.querySelectorAll("#handles circle").length === count, reply.corners.length);
    const [wx, wz] = reply.corners.at(-1).map(Number);
    expect(Math.abs(wx - x)).toBeLessThan(5);
    expect(Math.abs(wz - z)).toBeLessThan(5);
  }
});
