import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Config } from "../../src/config.js";
import { parse } from "../../src/formats/enfusion-text.js";
import { registerMissionTestAddon } from "../../src/tools/mission-test-addon.js";
import { CRF_GUID, LOBBY_GUID } from "../../src/utils/coalition-paths.js";
import { readGproj } from "../../src/workbench/cli.js";
import { rmSync } from "../helpers/rm-tree.js";

let afterMkdir: ((path: string) => void) | undefined;
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    mkdirSync: (...args: Parameters<typeof fs.mkdirSync>) => {
      const result = fs.mkdirSync(...args);
      afterMkdir?.(String(args[0]));
      return result;
    },
  };
});

type Args = { name: string; parentDir: string; missionClass?: string };
type Handler = (args: Args) => Promise<{ isError?: boolean; content: [{ text: string }] }>;
let scaffold: Handler;
let root: string;
let parentDir: string;
let config: Config;
const name = "TestHooks";
const scripts = "Scripts/Game";
const paths = [
  "addon.gproj", "README.md", `${scripts}/${name}SelfCheck.c`, `${scripts}/${name}Probe.c`,
  `${scripts}/${name}SyntheticLoad.c`, `${scripts}/${name}Hooks.c`,
];

function tree(dir: string): [string, string][] {
  const walk = (rel: string): [string, string][] =>
    readdirSync(join(dir, rel)).sort().flatMap((base): [string, string][] => {
      const child = rel ? `${rel}/${base}` : base;
      const path = join(dir, child);
      const entry = lstatSync(path);
      if (entry.isSymbolicLink()) return [[child, `link:${readlinkSync(path)}`]];
      if (entry.isDirectory()) return [[`${child}/`, "dir"], ...walk(child)];
      return [[child, readFileSync(path).toString("base64")]];
    });
  return walk("");
}
const hash = (dir: string) => createHash("sha256").update(JSON.stringify(tree(dir))).digest("hex");
const files = (dir: string) => tree(dir).map(([path]) => path).filter(path => !path.endsWith("/")).sort();
const create = (args: Partial<Args> = {}) => scaffold({ name, parentDir, ...args });
const projectFile = (id = name) => join(parentDir, id, "addon.gproj");

beforeEach(() => {
  for (const key of Object.keys(process.env)) if (key.startsWith("ENFUSION_")) vi.stubEnv(key, undefined);
  root = mkdtempSync(join(tmpdir(), "emcp-388-"));
  parentDir = join(root, "output");
  mkdirSync(parentDir);
  config = {
    projectPath: join(root, "projects"), gamePath: join(root, "install"),
    workbenchPath: join(root, "tools"), workshopPath: join(root, "protected-workshop-root"),
  } as Config;
  registerMissionTestAddon({
    registerTool: (_name: string, _schema: unknown, handler: Handler) => { scaffold = handler; },
  } as unknown as McpServer, config);
});
afterEach(() => {
  afterMkdir = undefined;
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it.each([undefined, "MissionMode"])("writes exactly the scaffold and reports the mount inputs (missionClass: %s)", async missionClass => {
  const dir = join(parentDir, name);
  const expected = missionClass ? [...paths, `${scripts}/${name}MissionHooks.c`] : paths;
  const r = await create({ missionClass });
  expect(r.isError).toBeUndefined();
  expect(tree(dir).map(([path]) => path).sort()).toEqual([...expected, "Scripts/", "Scripts/Game/"].sort());
  const { guid } = readGproj(projectFile());
  expect(r.content[0].text.split("\n")).toEqual([
    `Created test addon ${name}`, `gproj: ${projectFile()}`, `ID: ${name}`, `GUID: ${guid}`,
    `-addonsDir: ${parentDir}`, `-addons: ${name}`, "Files:", ...expected.map(path => join(dir, path)),
  ]);
  if (missionClass) {
    expect(readFileSync(join(dir, `${scripts}/${name}MissionHooks.c`), "utf8")).toMatch(/^modded class MissionMode\n\{/);
  }
  for (const path of expected) {
    const bytes = readFileSync(join(dir, path));
    expect(path).not.toMatch(/\.meta$/i);
    expect(bytes.subarray(0, 3).toString("hex")).not.toBe("efbbbf");
    expect(bytes.every(byte => byte <= 0x7f && byte !== 0x0d)).toBe(true);
    expect(bytes.includes(0x0a)).toBe(true);
  }
});

it("writes distinct 16-hex project GUIDs with exactly the base, CRF and Lobby dependencies", async () => {
  const dependencies = ["58D0FB3206B6F859", CRF_GUID, LOBBY_GUID];
  const guids = [];
  for (const id of [name, "OtherHooks"]) {
    expect((await create({ name: id })).isError).toBeUndefined();
    const path = projectFile(id);
    const { id: actualId, guid } = readGproj(path);
    expect(actualId).toBe(id);
    expect(guid).toMatch(/^[A-F0-9]{16}$/);
    expect(dependencies).not.toContain(guid);
    expect(parse(readFileSync(path, "utf8")).children.find(node => node.type === "Dependencies")?.values).toEqual(dependencies);
    guids.push(guid);
  }
  expect(guids[0]).not.toBe(guids[1]);
});

it("emits the exact self-check markers, server hook and CLI fallback", async () => {
  expect((await create()).isError).toBeUndefined();
  const script = (suffix: string) => readFileSync(join(parentDir, name, scripts, `${name}${suffix}.c`), "utf8");
  expect(script("SelfCheck")).toContain('"[TESTHOOKS_SELFCHECK] START"');
  expect(script("SelfCheck")).toContain('"[TESTHOOKS_SELFCHECK] DONE passed=%1 failed=%2"');
  const hooks = script("Hooks");
  expect(hooks).toMatch(/^modded class SCR_BaseGameMode\b/);
  expect(hooks).toMatch(/override protected void OnGameStart\(\)\s*\{\s*super\.OnGameStart\(\);\s*if \(!Replication\.IsServer\(\) \|\| m_TestHooksTestHooksRan\)\s*return;\s*m_TestHooksTestHooksRan = true;\s*TestHooksSelfCheck\.Run\(\);/);
  expect(hooks).toMatch(/string loadCount;\s*if \(!System\.GetCLIParam\("TestHooksSyntheticLoad", loadCount\)\)\s*loadCount = "0";\s*int count = loadCount\.ToInt\(\);\s*if \(count > 0\)\s*TestHooksSyntheticLoad\.Start\(count\);/);
  expect(script("Probe")).toContain("[TESTHOOKS_PROBE]");
  expect(script("SyntheticLoad")).toContain("[TESTHOOKS_LOAD] SKIP no seam");
});

async function refuses(args: Partial<Args>, reason: RegExp) {
  const before = hash(root);
  const r = await create(args);
  expect(r.isError).toBe(true);
  expect(r.content[0].text).toMatch(reason);
  expect(hash(root)).toBe(before);
}

it("refuses an identical second call without changing the first scaffold", async () => {
  expect((await create()).isError).toBeUndefined();
  await refuses({}, /already exists/);
});

it.each([
  [{ name: "bad-name" }, /valid Enforce identifier/],
  [{ name: "CON" }, /reserved name/],
  [{ missionClass: "Injected{}" }, /valid Enforce identifier/],
])("refuses an invalid name or class: %j", refuses);

it.each(["relative", "missing", "file"])("refuses a %s parent", async kind => {
  const path = kind === "relative" ? "relative" : join(root, kind);
  if (kind === "file") writeFileSync(path, "unchanged");
  await refuses({ parentDir: path }, /parentDir must be an (absolute local folder path|existing folder)/);
});

function mission() {
  const dir = join(root, "FixtureCRF");
  mkdirSync(join(dir, scripts), { recursive: true });
  writeFileSync(join(dir, "addon.gproj"), `GameProject {\n ID "CRF"\n GUID "${CRF_GUID}"\n}\n`);
  writeFileSync(join(dir, scripts, "Mission.c"), "class MissionMode\n{\n void StartMission() {}\n}\n");
  return dir;
}

it.each(["", scripts])("refuses a parent at or under a fixture addon: %j", async suffix => {
  await refuses({ parentDir: join(mission(), suffix) }, /is inside the addon .*addon\.gproj/);
});

it.each(["gamePath", "workbenchPath", "workshopPath", "env"] as const)("refuses the fixture forbidden root %s", async key => {
  const path = key === "env" ? join(root, "restricted") : config[key]!;
  mkdirSync(path);
  if (key === "env") vi.stubEnv("ENFUSION_FORBIDDEN_DIRS", path);
  await refuses({ parentDir: path }, /is inside .*game or Tools install, Workshop cache, or ENFUSION_FORBIDDEN_DIRS/);
});

it.each([["parent", false], ["parent", true], ["target", false], ["target", true]] as const)(
  "refuses a linked %s (dangling: %s)",
  async (at, dangling) => {
    const destination = join(root, "destination");
    if (!dangling) {
      mkdirSync(destination);
      writeFileSync(join(destination, "sentinel"), "unchanged");
    }
    const link = at === "parent" ? join(root, "linked") : join(parentDir, name);
    symlinkSync(destination, link, process.platform === "win32" ? "junction" : "dir");
    await refuses(at === "parent" ? { parentDir: link } : {}, /linked parent|link that leads nowhere|already exists/);
  },
);

it("reports leftovers when a file is planted at a later path during creation", async () => {
  const dir = join(parentDir, name);
  const planted = join(dir, `${scripts}/${name}Probe.c`);
  const fixture = mission();
  const before = hash(fixture);
  afterMkdir = path => {
    if (path === join(dir, scripts)) writeFileSync(planted, "not ours", { flag: "wx" });
  };
  const r = await create();
  expect(r.isError).toBe(true);
  const text = r.content[0].text;
  expect(text).not.toMatch(/^Created test addon/m);
  expect(text).toContain(`File already exists: ${planted}`);
  for (const leftover of [dir, projectFile(), join(dir, "README.md"), join(dir, `${scripts}/${name}SelfCheck.c`)]) {
    expect(text.split("\n").some(line => line.includes(leftover) && /left in place/i.test(line)), leftover).toBe(true);
  }
  expect(files(dir)).toEqual(paths.slice(0, 4).sort());
  expect(readFileSync(planted, "utf8")).toBe("not ours");
  expect(hash(fixture)).toBe(before);
});

it("keeps Q3a and Q3b out of the mission with positive controls in the scaffold", async () => {
  const fixture = mission();
  const before = hash(fixture);
  const hits = (dir: string) => files(dir).filter(path => path.endsWith(".c")).flatMap(path => {
    const code = readFileSync(join(dir, path), "utf8");
    return [...code.matchAll(/\bSystem\.(IsCLIParam|GetCLIParam)\s*\(|\b(\w*(?:SelfCheck|Probe)\w*(?:(?:\.|::)\w+)?)\s*\(|\bclass\s+(\w*(?:SelfCheck|Probe)\w*)/g)]
      .map(match => match[1] ? "Q3a" : "Q3b");
  });
  expect(hits(fixture)).toEqual([]);
  expect((await create({ parentDir: root })).isError).toBeUndefined();
  expect(hash(fixture)).toBe(before);
  expect(hits(fixture)).toEqual([]);
  expect(hits(join(root, name))).toEqual(expect.arrayContaining(["Q3a", "Q3b"]));
});
