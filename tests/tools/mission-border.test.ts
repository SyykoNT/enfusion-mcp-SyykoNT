import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as border from "../../src/coalition/game-border.js";
import type { Config } from "../../src/config.js";
import { registerTools } from "../../src/server.js";
import { registerMissionBorder } from "../../src/tools/mission-border.js";
import { CRF_GUID, CRF_MARKER, LOBBY_GUID } from "../../src/utils/coalition-paths.js";
import { rmSync } from "../helpers/rm-tree.js";
import { buildTestPak } from "../pak/test-pak.js";

const record = vi.hoisted(() => ({ reads: [] as string[], writes: [] as string[], deny: "" }));
vi.mock("../../src/utils/coalition-paths.js", async (orig) => ({
  ...await orig<typeof import("../../src/utils/coalition-paths.js")>(),
  guideProjectsDir: () => join(root, "guide-projects"),
}));
vi.mock("node:fs", async (orig) => {
  const actual = await orig<typeof import("node:fs")>();
  const openSync: typeof actual.openSync = (path, flags, mode) => {
    (flags === "r" ? record.reads : record.writes).push(String(path));
    if (record.deny && String(path).endsWith(record.deny)) throw Object.assign(new Error("access denied"), { code: "EACCES" });
    return actual.openSync(path, flags, mode);
  };
  const readFileSync = ((path: string, ...args: []) => {
    record.reads.push(String(path));
    return actual.readFileSync(path, ...args);
  }) as typeof actual.readFileSync;
  const writers = Object.fromEntries(([
    "appendFileSync", "chmodSync", "copyFileSync", "mkdirSync", "renameSync", "rmSync",
    "rmdirSync", "truncateSync", "unlinkSync", "writeFileSync", "writeSync",
  ] as const).map((key) => [key, (...args: [never, never, never]) => {
    record.writes.push(`${key}: ${String(args[0])}`);
    return Reflect.apply(actual[key], undefined, args);
  }]));
  return { ...actual, ...writers, openSync, readFileSync };
});

const shape = fs.readFileSync(new URL("../fixtures/border/shape.layer", import.meta.url), "utf8");
const points = [[100, 100], [100, 800], [400, 1200], [1000, 900], [1200, 300], [700, 150]];
const world = "Worlds/Test/Border.ent", layers = "Worlds/Test/Border_Layers";
let root: string, crf: string, config: Config;
const clients: Client[] = [];
function write(path: string, content: string | Buffer, base = crf): void {
  const file = join(base, path);
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
function linkedCrfFixture(): string {
  const linked = join(root, "linked", "CRF");
  const gitdir = join(crf, ".git", "worktrees", "linked");
  write(".git", `gitdir: ${gitdir}\n`, linked);
  write("commondir", "../..\n", gitdir);
  write("gitdir", `${join(linked, ".git")}\n`, gitdir);
  write(CRF_MARKER, "", linked);
  write(world, "SubScene {\n}\n", linked);
  write(`${layers}/linked.layer`, shape, linked);
  return linked;
}
function packedWorkshopFixture() {
  const workshopPath = join(root, "workshop");
  const packedCrf = join(workshopPath, `FixtureCRF_${CRF_GUID}`);
  const packedLobby = join(workshopPath, `FixtureLobby_${LOBBY_GUID}`);
  write("base.pak", buildTestPak([
    { path: world, content: "SubScene {\n}\n", compress: false },
    { path: `${layers}/sub/packed.LAYER`, content: shape, compress: true },
  ]), packedCrf);
  write("ServerData.json", '{"revision":{"version":"1.2.3"}}', packedLobby);
  const lobbyPak = (content: string | Buffer) => write("lobby.pak", buildTestPak([
    { path: border.LOBBY_BORDER_FILE, content, compress: true },
  ]), packedLobby);
  lobbyPak("hello\n");
  return { workshopPath, packedCrf, packedLobby, lobbyPak };
}
beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), "mission-border-"));
  const projectPath = join(root, "projects");
  crf = join(projectPath, "CRF");
  config = {
    projectPath, defaultMod: "CRF", workbenchHost: "127.0.0.1", workbenchPort: 1, autoWatch: false,
    gamePath: join(root, "no-game"), workbenchPath: join(root, "no-wb"),
    dataDir: join(root, "no-index"), patternsDir: join(root, "no-patterns"),
    serverPath: join(root, "no-server"), steamcmdPath: join(root, "no-steamcmd"),
    serverProfilePath: join(root, "no-server-profile"), clientProfilesRoot: join(root, "no-client-profile"),
    packedPath: join(root, "no-exports"), buildRecords: [],
  };
  write(CRF_MARKER, "");
  write(world, "SubScene {\n}\n");
  fs.mkdirSync(join(crf, layers));
});
afterEach(async () => {
  record.deny = "";
  vi.restoreAllMocks();
  await Promise.all(clients.splice(0).map((c) => c.close()));
  rmSync(root, { recursive: true, force: true });
});
async function connect(full = false, extra: Partial<Config> = {}): Promise<Client> {
  const server = new McpServer({ name: "border-test", version: "1" });
  (full ? registerTools : registerMissionBorder)(server, { ...config, ...extra });
  const client = new Client({ name: "border-test-client", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  clients.push(client);
  return client;
}
async function call(args: Record<string, unknown>, client?: Client, format = "json") {
  const r = await (client ?? await connect()).callTool({
    name: "mission_border", arguments: { action: "check", mapSize: [4000, 3000], format, ...args },
  }) as { content: { text: string }[]; isError?: boolean };
  const text = r.content[0].text;
  const svg = r.content[1]?.text;
  if (args.action === "render") {
    expect(text).toContain("PREVIEW, NOT PROOF");
    if (!r.isError) expect(svg).toContain("PREVIEW, NOT PROOF");
    else expect(svg).toBeUndefined();
  }
  return { text, svg, isError: !!r.isError, data: text.startsWith("{") ? JSON.parse(text) : undefined };
}

it("C11 reports COA_PolyZone as not a game border (rule 1)", async () => {
  write("poly.layer", shape.replace("COA_GameBorder TestBorder", "COA_PolyZone PolyFixture").replace(border.STOCK_BORDER, "{00}Zone.et"));
  const r = await call({ layer: "poly.layer" });
  expect(r.isError).toBe(false);
  expect(r.data).toMatchObject({ status: "not_found", borders: [], notes: [expect.stringContaining("not a game border (rule 1)")] });
  expect(r.data.rule8).toContain("not checked");
});
it("C16 refuses invalid point counts and non-numeric values using the registered schema", async () => {
  const client = await connect();
  for (const p of [[], points.slice(0, 1), points.slice(0, 2), [...points.slice(0, 2), ["oops", 100]], [...points.slice(0, 2), [null, 100]]]) {
    expect((await call({ points: p }, client)).isError).toBe(true);
  }
  expect((await call({ points, extra: true }, client)).isError).toBe(true);
});
it.each([true, false])("C17 assumed reversal %s leaves R1 incomplete", async (reversed) => {
  const r = await call({ points, reversed });
  expect(r.isError).toBe(false);
  expect(r.data.status).toBe("incomplete");
  expect(r.data.borders[0].rules[0]).toMatchObject({ rule: 1, status: "incomplete", detail: expect.stringContaining(reversed ? "assumed reversed" : "assumed not reversed") });
});
it("C18 scans nested uppercase layer extensions and reports individual verdicts", async () => {
  write(`${layers}/sub/pass.LAYER`, shape);
  write(`${layers}/fail.layer`, shape.replace(" Points {", " m_bReversed 0\n Points {"));
  const r = await call({ world });
  expect(r.isError).toBe(false);
  expect(r.data.status).toBe("fail");
  expect(r.data.scope).toContain("prefab ancestry is not scanned");
  expect(r.data.borders.map((b: { id: string; status: string }) => [b.id, b.status]))
    .toEqual([[`${layers}/fail.layer:1`, "fail"], [`${layers}/sub/pass.LAYER:1`, "pass"]]);
});
it.each([
  ["unreadable", shape, "access denied"],
  ["malformed", "COA_GameBorder Broken {", "never closed"],
  ["rotated", shape.replace(" Points {", " angleY 45\n Points {"), "non-identity angleY"],
  ["invalid UTF-8", Buffer.from([0xc0, 0xaf]), "utf-8"],
] as const)("C19 refuses a world with an %s layer but preserves the passing border", async (kind, content, reason) => {
  write(`${layers}/pass.layer`, shape);
  write(`${layers}/bad.layer`, content);
  if (kind === "unreadable") record.deny = "bad.layer";
  const r = await call({ world });
  expect(r.isError).toBe(true);
  expect(r.data.status).toBe("refused");
  expect(r.data.borders).toContainEqual(expect.objectContaining({ status: "pass" }));
  expect(r.text).toContain("bad.layer");
  expect(r.text).toContain(reason);
});
it("C20 distinguishes no borders from two passing borders and warns for two", async () => {
  const client = await connect();
  expect((await call({ world }, client)).data.status).toBe("not_found");
  write(`${layers}/double.layer`, shape + "\n" + shape);
  const r = await call({ world }, client);
  expect(r.data.status).toBe("pass");
  expect(r.data.borders.map((b: { status: string }) => b.status)).toEqual(["pass", "pass"]);
  expect(r.data.notes).toEqual([expect.stringContaining("Two or more")]);
});
it("C21 refuses traversal, escaped junction, UNC, device, absolute and wrong-extension reads", async () => {
  write("outside/x.layer", shape, root);
  write("x.txt", shape);
  const outside = join(root, "outside");
  fs.symlinkSync(outside, join(crf, "link"), "junction");
  try {
    const client = await connect();
    record.reads.length = 0;
    for (const layer of ["..\\..\\x.layer", "link/x.layer", "\\\\server\\share\\x.layer", "\\\\?\\C:\\x.layer", join(outside, "x.layer"), "x.txt"]) {
      const r = await call({ layer }, client);
      expect(r.data.status, layer).toBe("refused");
    }
    expect(record.reads.filter((path) => /\.(?:layer|txt)$/i.test(path))).toEqual([]);
  } finally { fs.unlinkSync(join(crf, "link")); }
});
it("C22 refuses zero, negative, a triple and a size over the limit", async () => {
  const client = await connect();
  for (const mapSize of [0, -1, [1, 2, 3], 100001]) {
    expect((await call({ points, mapSize }, client)).isError).toBe(true);
  }
});
it("C23 treats missing, matching and changed Lobby scripts as drift only, and refuses an explicit invalid Lobby", async () => {
  write("border.layer", shape);
  const client = await connect();
  const lobbyPath = join(config.projectPath, "COALITION-Lobby");
  const noLobby = await call({ layer: "border.layer" }, client);
  expect(noLobby.data).toMatchObject({ lobby: "Lobby not found; drift not checked", status: "pass" });
  fs.mkdirSync(lobbyPath);
  expect((await call({ layer: "border.layer" }, client)).data).toMatchObject({
    drift: "WARNING: this Lobby has no COA_BorderBase.c", status: "pass",
  });
  const compare = border.lobbyDrift;
  vi.spyOn(border, "lobbyDrift").mockImplementation((bytes) => compare(bytes, "ce013625030ba8dba906f756967f9e9ca394464a"));
  for (const [bytes, expected] of [["hello\n", "matches"], ["hello\r\n", "matches"], ["other\n", "WARNING"]]) {
    write(border.LOBBY_BORDER_FILE, bytes, lobbyPath);
    const r = await call({ layer: "border.layer" }, client);
    expect(r.data.drift).toContain(expected);
    expect(r.data.borders).toEqual(noLobby.data.borders);
  }
  expect((await call({ layer: "border.layer", lobbyPath: root }, client)).data.status).toBe("refused");
});
it("does not follow a Lobby script junction outside the Lobby copy", async () => {
  const lobby = join(config.projectPath, "COALITION-Lobby");
  const external = join(root, "external");
  fs.mkdirSync(lobby);
  write(border.LOBBY_BORDER_FILE, "other\n", external);
  write("border.layer", shape);
  fs.symlinkSync(join(external, "Scripts"), join(lobby, "Scripts"), "junction");
  try {
    record.reads.length = 0;
    expect((await call({ layer: "border.layer" })).data).toMatchObject({
      drift: expect.stringContaining("could not be read"), status: "pass",
    });
    expect(record.reads.filter((path) => path.endsWith("COA_BorderBase.c"))).toEqual([]);
  } finally { fs.unlinkSync(join(lobby, "Scripts")); }
});
it("C24 excludes mission_border when Coalition is off or in a profile session", async () => {
  const names = async (extra: Partial<Config>) => (await (await connect(true, extra)).listTools()).tools.map((t) => t.name);
  expect(await names({ coalitionTools: false })).not.toContain("mission_border");
  expect(await names({ coalitionTools: true, profile: "fixture" })).not.toContain("mission_border");
  expect(await names({ coalitionTools: true })).toContain("mission_border");
});
it("C25 scans a registered linked CRF and resolves its sibling Lobby explicitly and by discovery", async () => {
  const crfPath = linkedCrfFixture();
  const lobbyPath = join(dirname(crfPath), "COALITION-Lobby");
  write(border.LOBBY_BORDER_FILE, "hello\n", lobbyPath);
  const client = await connect();
  for (const lobby of [undefined, lobbyPath]) {
    const r = await call({ world, crfPath, lobbyPath: lobby }, client);
    expect(r.data).toMatchObject({
      lobby: expect.stringContaining(lobbyPath), status: "pass",
      borders: [{ id: `${layers}/linked.layer:1`, status: "pass" }],
    });
  }
});
it("C26 refuses forged, missing and non-CRF paths without opening a world or layer", async () => {
  const linked = linkedCrfFixture();
  const forged = join(root, "forged");
  write(".git", fs.readFileSync(join(linked, ".git")), forged);
  write(CRF_MARKER, "", forged);
  write(world, "SubScene {\n}\n", forged);
  write(`${layers}/forged.layer`, shape, forged);
  const notCrf = join(config.projectPath, "NotCRF");
  write(world, "SubScene {\n}\n", notCrf);
  write(`${layers}/not-crf.layer`, shape, notCrf);
  const client = await connect();
  record.reads.length = 0;
  for (const crfPath of [forged, join(config.projectPath, "Missing"), notCrf]) {
    const r = await call({ world, crfPath }, client);
    expect(r.isError).toBe(true);
    expect(r.data).toMatchObject({ status: "refused", errors: [expect.stringContaining("crfPath")], borders: [] });
  }
  expect(record.reads.filter((path) => /\.(?:ent|layer)$/i.test(path))).toEqual([]);
});
it.each(["workshop", undefined] as const)("C27 scans a packed Workshop world with source %s and names the Workshop Lobby", async (source) => {
  const { workshopPath, packedLobby } = packedWorkshopFixture();
  if (!source) fs.unlinkSync(join(crf, CRF_MARKER));
  const compare = border.lobbyDrift;
  vi.spyOn(border, "lobbyDrift").mockImplementation((bytes) => compare(bytes, "ce013625030ba8dba906f756967f9e9ca394464a"));
  const r = await call({ world, source }, await connect(false, { workshopPath }));
  expect(r.isError).toBe(false);
  expect(r.data).toMatchObject({
    lobby: `Lobby: Workshop 1.2.3 (${packedLobby})`, drift: expect.stringContaining("matches"), status: "pass",
    borders: [{ id: `${layers}/sub/packed.LAYER:1`, status: "pass" }],
  });
});
it("C28 refuses a corrupt pak next to a valid one without discarding the passing border", async () => {
  const { workshopPath, packedCrf } = packedWorkshopFixture();
  write("corrupt.pak", Buffer.alloc(56), packedCrf);
  const r = await call({ world, source: "workshop" }, await connect(false, { workshopPath }));
  expect(r.isError).toBe(true);
  expect(r.data).toMatchObject({
    status: "refused", errors: [expect.stringContaining("corrupt.pak")], borders: [{ status: "pass" }],
  });
});
it.each([true, false])("C28 refuses a linked pak without opening it (inside addon: %s)", async (inside) => {
  const { workshopPath, packedCrf } = packedWorkshopFixture();
  const target = join(inside ? packedCrf : root, "target");
  fs.mkdirSync(target);
  const link = join(packedCrf, "linked.pak");
  fs.symlinkSync(target, link, "junction");
  try {
    const client = await connect(false, { workshopPath });
    record.reads.length = 0;
    const r = await call({ world, source: "workshop" }, client);
    expect(r.isError).toBe(true);
    expect(r.data).toMatchObject({
      status: "refused",
      errors: [inside ? "linked.pak: linked pak not scanned" : "Workshop file leaves its addon root: linked.pak"],
      borders: inside ? [{ status: "pass" }] : [],
    });
    expect(record.reads.filter((path) => path.endsWith("linked.pak"))).toEqual([]);
  } finally { fs.unlinkSync(link); }
});
it("C29 warns instead of matching when the packed Lobby script exceeds 16 MiB", async () => {
  const { workshopPath, lobbyPak } = packedWorkshopFixture();
  lobbyPak(Buffer.alloc(16 * 1024 * 1024 + 1));
  const r = await call({ world, source: "workshop" }, await connect(false, { workshopPath }));
  expect(r.data).toMatchObject({
    drift: "WARNING: COA_BorderBase.c could not be read; drift not checked",
    status: "pass",
  });
  expect(r.text).not.toContain("matches");
});
it.each([false, true])("D7 checking a world makes no filesystem writes (packed: %s)", async (packed) => {
  const { workshopPath } = packed ? packedWorkshopFixture() : { workshopPath: undefined };
  if (!packed) write(`${layers}/pass.layer`, shape);
  const snapshot = () => Object.fromEntries(fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile()).map((e) => [join(e.parentPath, e.name), fs.readFileSync(join(e.parentPath, e.name), "base64")]));
  const before = snapshot();
  const client = await connect(false, { workshopPath });
  record.writes.length = 0;
  const r = await call({ world, source: packed ? "workshop" : undefined }, client, "text");
  expect(r.text).toMatch(packed ? /^Lobby: Workshop 1\.2\.3 .+\nWARNING: .+\nStatus: pass\nScope:/
    : /^Lobby not found; drift not checked\nStatus: pass\nScope:/);
  expect(r.text).toMatch(/Rule 8 .+ not checked; only verify or a person proves the fill\.$/);
  expect(record.writes).toEqual([]);
  expect(snapshot()).toEqual(before);
});

const exact = (p: (string | number)[][]) => p.map((pair) => pair.map(String));
const failed = (b: { rules: { status: string; rule: number }[] }) => b.rules.filter((r) => r.status === "fail").map((r) => r.rule);
const shapeA = [[100, 100], [50, 800], [400, 2950], [3950, 900], ...points.slice(4)];
const shapeA4 = [[100, 100], [1, 800], [400, 2998], [3996, 900], ...points.slice(4)];
const midClose = [...points.slice(0, 2), [100, "800.099999999"], ...points.slice(2)];
const closingClose = [...points, ["100.05", 100]];

it("X1 fixes A0, A3 and A4 to the same exact Shape A and passes R2 through R7", async () => {
  const client = await connect();
  for (const [p, oldX] of [
    [[[0, 800], [400, 3000], [4000, 900], ...points.slice(4), points[0]], 0],
    [[...shapeA4.slice(1), shapeA4[0]], 1],
    [shapeA4, 1],
  ] as const) {
    const r = await call({ action: "fix", points: p }, client);
    expect(r.data.status).toBe("incomplete");
    expect(r.data.borders[0].points).toEqual(exact(shapeA));
    expect(r.data.borders[0].rules.slice(1).map((row: { status: string }) => row.status)).toEqual(Array(6).fill("pass"));
    expect(r.data.changes).toContain(`Moved (${oldX}, 800) to (50, 800) (50 m inset).`);
  }
});
it("X2 leaves Shape A unchanged and says nothing to fix in text and JSON", async () => {
  const client = await connect();
  const args = { action: "fix", points: shapeA };
  const r = await call(args, client);
  expect(r.data.changes).toEqual(["nothing to fix"]);
  expect(r.data.borders[0].points).toEqual(exact(shapeA));
  const { text } = await call(args, client, "text");
  expect(text).toContain("nothing to fix");
  expect(text).toContain(`Points [X, Z]: ${JSON.stringify(exact(shapeA))}`);
});
it("X3 reverses and rotates counter-clockwise Shape A", async () => {
  const r = await call({ action: "fix", points: [shapeA[0], ...shapeA.slice(1).reverse()] });
  expect(r.data.borders[0].points).toEqual(exact(shapeA));
  expect(r.data.changes).toEqual(["Reversed to clockwise winding.", "Rotated start to (100, 100)."]);
});
it("X4 fix drops the later and closing points but keeps an exact 0.1 m pair", async () => {
  const client = await connect();
  for (const [p, dropped] of [[midClose, "(100, 800.099999999)"], [closingClose, "(100.05, 100)"]] as const) {
    const r = await call({ action: "fix", points: p }, client);
    expect(r.data.borders[0].points).toEqual(exact(points));
    expect(r.data.changes).toEqual([`Dropped ${dropped} (closer than 0.1 m).`]);
  }
  const p = [...points.slice(0, 2), [100, "800.1"], ...points.slice(2)];
  const r = await call({ action: "fix", points: p }, client);
  expect(r.data.borders[0].points).toEqual(exact(p));
  expect(r.data.borders[0].rules[4]).toMatchObject({ status: "pass", detail: expect.stringContaining("WARNING") });
});
it("X5 render drops the earlier point in a close chain and leaves the closing pair", async () => {
  const client = await connect();
  const chain = [...midClose.slice(0, 3), ["100.01", "800.099999999"], ...midClose.slice(3)];
  const render = (p: unknown) => call({ action: "render", reversed: false, points: p }, client);
  expect((await render(midClose)).svg).toContain('d="M 100,2900 100,2199.900000001 400,1800 1000,2100 1200,2700 700,2850 Z"');
  expect((await render(chain)).svg).toContain('d="M 100,2900 100.01,2199.900000001 400,1800 1000,2100 1200,2700 700,2850 Z"');
  expect((await render(closingClose)).svg).toContain('d="M 100,2900 100,2200 400,1800 1000,2100 1200,2700 700,2850 100.05,2900 Z"');
});
it("X6 fix drops a duplicate created by clamping", async () => {
  const r = await call({ action: "fix", points: [shapeA4[0], [1, 800], [2, 800], ...shapeA4.slice(2)] });
  expect(r.data.borders[0].points).toEqual(exact(shapeA));
  expect(r.data.changes).toContain("Moved (2, 800) to (50, 800) (50 m inset).");
  expect(r.data.changes).toContain("Dropped (50, 800) (closer than 0.1 m).");
});
it("X7 fix reports an unrepairable R3 crossing and chooses a clear bridge on a tie", async () => {
  const client = await connect();
  const crossing = [[-20, -20], [-21, 0], [0, -21], [10, 10]];
  const r = await call({ action: "fix", points: crossing, mapSize: undefined }, client);
  expect(r.data.status).toBe("fail");
  expect(r.data.borders[0].rules[2]).toMatchObject({ status: "fail", detail: expect.stringMatching(/bridge touches or crosses .+; fix cannot repair this without a shape change/) });
  expect(r.data.borders[0].points).toHaveLength(4);
  const tied = [[0, 100], [0, 200], [200, 200], [200, 50], [50, 50]];
  const t = await call({ action: "fix", points: tied, mapSize: undefined }, client);
  expect(t.data.borders[0].points).toEqual(exact([tied[4], ...tied.slice(0, 4)]));
});
it("X8 fix returns bow tie points and reports the unrepairable R7 failure", async () => {
  const bow = [[100, 100], [200, 200], [100, 200], [200, 100]];
  const r = await call({ action: "fix", points: bow });
  expect(r.data.status).toBe("fail");
  expect(r.data.borders[0].points).toEqual(exact(bow));
  expect(r.data.borders[0].rules[6]).toMatchObject({ status: "fail", detail: expect.stringContaining("fix cannot repair this without a shape change") });
});
it("X9 fix skips the clamp without size and keeps provable R4 and R6 failures", async () => {
  const r = await call({ action: "fix", points: shapeA4, mapSize: undefined });
  expect(r.data.status).toBe("fail");
  expect(failed(r.data.borders[0])).toEqual([4, 6]);
  expect(r.data.borders[0].points).toEqual(exact(shapeA4));
  expect(r.data.changes).toEqual(["nothing to fix"]);
});
it.each([[80, 4000], [4000, 100]])("X10 fix refuses size %s x %s when the inset has no room", async (x, z) => {
  const r = await call({ action: "fix", points, mapSize: [x, z] });
  expect(r.isError).toBe(true);
  expect(r.data.errors).toEqual(["map too small for the 50 m inset"]);
});
it("X11 fix refuses a collapse below three points", async () => {
  const r = await call({ action: "fix", points: [[100, 100], [100, 100.05], [200, 100], [200, 100.05]] });
  expect(r.isError).toBe(true);
  expect(r.data.errors).toEqual(["fewer than three points after fix"]);
});
it.each(["fix", "render"])("X12 %s refuses an ambiguous, unknown or absent border and selects an exact id", async (action) => {
  write(`${layers}/a.layer`, shape);
  write(`${layers}/b.layer`, shape.replace(" Points {", " m_bReversed 0\n Points {"));
  const client = await connect();
  for (const borderId of [undefined, "bad"]) {
    const r = await call({ action, world, borderId }, client);
    expect(r.isError).toBe(true);
    expect(r.data.errors[0]).toContain(`${layers}/a.layer:1, ${layers}/b.layer:1`);
  }
  const borderId = `${layers}/b.layer:1`;
  const r = await call({ action, world, borderId }, client);
  expect(r.isError).toBe(false);
  expect(r.data.borders).toMatchObject([{ id: borderId, status: "fail" }]);
  if (action === "fix") expect(r.data.borders[0].rules[0]).toMatchObject({ detail: expect.stringContaining("placement unchanged") });
  else expect(r.data.reversal).toBe("Effective shading: not reversed.");
  write("empty.layer", "// no border\n");
  expect((await call({ action, layer: "empty.layer" }, client)).data.status).toBe("refused");
  write(`${layers}/bad.layer`, "COA_GameBorder Broken {");
  expect((await call({ action, world, borderId }, client)).data.status).toBe("refused");
});
it("X13 render emits exact reversed ring order, even-odd fill, red outline, dashed 50 m inset and north-up axes", async () => {
  const r = await call({ action: "render", points }, undefined, "text");
  expect(r.text).toContain("Assumed shading: reversed");
  expect(r.text).toContain("2.1 px");
  expect(r.svg).toContain('d="M 100,2900 0,3000 4000,3000 4000,0 0,0 0,3000 100,2900 100,2200 400,1800 1000,2100 1200,2700 700,2850 Z"');
  for (const part of ['fill-rule="evenodd"', 'stroke="red"', 'x="50" y="50" width="3900" height="2900"', 'stroke-dasharray=', "X (m), east right", "Z (m), north up"]) {
    expect(r.svg).toContain(part);
  }
});
it("X14 render uses area-only fill for a placement override or explicit assumption", async () => {
  write("border.layer", shape.replace(" Points {", " m_bReversed 0\n Points {"));
  const client = await connect();
  const placed = await call({ action: "render", layer: "border.layer" }, client);
  const assumed = await call({ action: "render", points, reversed: false }, client);
  expect(placed.data.reversal).toBe("Effective shading: not reversed.");
  expect(assumed.data.reversal).toBe("Assumed shading: not reversed.");
  for (const r of [placed, assumed]) expect(r.svg).toContain('d="M 100,2900 100,2200 400,1800 1000,2100 1200,2700 700,2850 Z"');
});
it("X15 render refuses no size and displays escaped layer labels and drift in SVG and text", async () => {
  const client = await connect();
  const r = await call({ action: "render", points, mapSize: undefined }, client);
  expect(r.isError).toBe(true);
  expect(r.text).toContain("render requires mapSize");
  write("border.layer", shape.replace("TestBorder", '"<script> & Fixture"'));
  write(border.LOBBY_BORDER_FILE, "different Lobby", join(config.projectPath, "COALITION-Lobby"));
  const warning = await call({ action: "render", layer: "border.layer" }, client, "text");
  expect(warning.text).toContain("WARNING: COA_BorderBase.c differs");
  expect(warning.svg).toContain("WARNING: COA_BorderBase.c differs");
  expect(warning.svg).toContain("&lt;script&gt; &amp; Fixture");
  expect(warning.svg).not.toContain("<script>");
});
it.each([false, true])("X16 fix and render agree on decoded points, layer and world without writes (packed: %s)", async (packed) => {
  const { workshopPath } = packed ? packedWorkshopFixture() : { workshopPath: undefined };
  const layer = packed ? `${layers}/sub/packed.LAYER` : `${layers}/a.layer`;
  if (!packed) write(layer, shape);
  const snapshot = () => Object.fromEntries(fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile()).map((e) => [join(e.parentPath, e.name), fs.readFileSync(join(e.parentPath, e.name), "base64")]));
  const before = snapshot();
  const client = await connect(false, { workshopPath });
  record.writes.length = 0;
  for (const action of ["fix", "render"]) {
    const expected = await call({ action, points }, client);
    for (const source of [{ world }, { layer }]) {
      const actual = await call({ action, ...source, source: packed ? "workshop" : "clone" }, client);
      expect(actual.isError).toBe(false);
      expect(actual.data.status).toBe("pass");
      expect(actual.data.borders[0].points).toEqual(expected.data.borders[0].points);
      if (action === "fix") expect(actual.data.changes).toEqual(expected.data.changes);
      else expect(actual.svg?.match(/<path .+\/>/)?.[0]).toBe(expected.svg?.match(/<path .+\/>/)?.[0]);
    }
  }
  expect(record.writes).toEqual([]);
  expect(snapshot()).toEqual(before);
});
it("X16 fix and render keep translated coordinates exact even beyond the input digit limit", async () => {
  write("border.layer", shape.replace(" Points {", " coords 9999999.000000001 0 0\n Points {"));
  const client = await connect();
  const fixed = await call({ action: "fix", layer: "border.layer", mapSize: undefined }, client);
  expect(fixed.data.borders[0].points[0]).toEqual(["10000099.000000001", "100"]);
  expect(fixed.data.changes).toEqual(["nothing to fix"]);
  expect((await call({ action: "render", layer: "border.layer" }, client)).svg).toContain('d="M 10000099.000000001,2900 ');
});
