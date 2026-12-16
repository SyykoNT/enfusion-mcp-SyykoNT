import { describe, it, expect, afterAll, vi } from "vitest";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { fstatSync, linkSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, renameSync, writeFileSync, readdirSync, statSync, symlinkSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import type { Config } from "../../src/config.js";
import { addonDepsReport, samePath, type Finding } from "../../src/tools/addon-deps.js";
import { buildTestPak, buildRdb } from "../pak/test-pak.js";
import { LOBBY_GUID } from "../../src/utils/coalition-paths.js";
import { myGamesDir } from "../../src/utils/game-paths.js";

vi.mock("node:child_process", async original => {
  const cp = await original<typeof import("node:child_process")>();
  return { ...cp, execFile: vi.fn(cp.execFile), execFileSync: vi.fn(cp.execFileSync), spawn: vi.fn(cp.spawn), spawnSync: vi.fn(cp.spawnSync) };
});

vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});

const V = "58D0FB3206B6F859";
const root = mkdtempSync(join(tmpdir(), "emcp-deps-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const put = (dir: string, files: Record<string, string>) => {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
};
const gproj = (id: string, guid: string, deps: string[]) => `GameProject {\n ID "${id}"\n GUID "${guid}"\n TITLE "${id}"\n Dependencies {\n  ${deps.map((d) => `"${d}"`).join(" ")}\n }\n}\n`;
const packed = (dir: string, gp: string, scripts: Record<string, string>, guids: Record<string, string>, extra: Record<string, string> = {}) => {
  put(dir, { "addon.gproj": gp, ...extra });
  writeFileSync(join(dir, "data.pak"), buildTestPak(Object.entries(scripts).map(([path, content]) => ({ path, content, compress: false }))));
  writeFileSync(join(dir, "resourceDatabase.rdb"), buildRdb(guids));
};
const sd = (name: string, version: string, gameVersion: string, deps: Array<[string, string]> = []) => ({
  "ServerData.json": `﻿{"name":"${name}","revision":{"version":"${version}"}}`,
  meta: `﻿{"meta":{"versions":[{"version":"${version}","gameVersion":"${gameVersion}","dependencies":[${deps.map(([id, n]) => `{"assetId":"${id}","assetName":"${n}"}`).join(",")}]}]}}`,
});

const game = join(root, "game"), ws = join(root, "workshop"), projects = join(root, "projects");
packed(join(game, "addons", "data"), gproj("ArmaReforger", V, []), { "scripts/Game/Base.c": "class BaseThing\n{\n\tvoid OnInit() {}\n}\n" }, { "Prefabs/V.et": "1000000000000001" });
packed(join(ws, "ModB_BBBBBBBBBBBBBBBB"), gproj("ModB", "BBBBBBBBBBBBBBBB", [V]), {}, { "Prefabs/B.et": "2000000000000001", "Prefabs/Shared.et": "2000000000000002" }, sd("Mod B", "1.0", "1.7.0.54"));
mkdirSync(join(ws, "ModB_BBBBBBBBBBBBBBBB", "temp", "addon.gproj"), { recursive: true });
packed(join(ws, "ModE_EEEEEEEEEEEEEEEE"), gproj("ModE", "EEEEEEEEEEEEEEEE", [V, "BBBBBBBBBBBBBBBB"]),
  { "scripts/Game/E.c": "class E_Used\n{\n\toverride void OnInit() {}\n}\n" }, {}, sd("Mod E", "2.0", "1.8.0.13", [["dddddddddddddddd", "Mod D"]]));
packed(join(ws, "ModF_FFFFFFFFFFFFFFFF"), gproj("ModF", "FFFFFFFFFFFFFFFF", [V]), { "scripts/Game/F.c": "class F_Only\n{\n}\n" }, { "Prefabs/Shared.et": "2000000000000002" }, sd("Mod F", "1.0", ""));
mkdirSync(join(ws, "ModF_FFFFFFFFFFFFFFFF", "temp", "data.pak"), { recursive: true });
packed(join(ws, "ModO_0A0A0A0A0A0A0A0A"), gproj("ModO", "0A0A0A0A0A0A0A0A", [V]), { "scripts/Game/O.c": "class O_Unused\n{\n}\n" }, { "Prefabs/O.et": "5000000000000001" }, sd("Mod O", "1.0", ""));
packed(join(ws, "ModU_9999999999999999"), gproj("ModU", "9999999999999999", [V]), {}, { "Prefabs/Boat.et": "3000000000000001" }, sd("Mod U", "1.0", ""));
packed(join(ws, "ModC_CCCCCCCCCCCCCCCC"), gproj("ModC", "CCCCCCCCCCCCCCCC", [V]), {}, {}, sd("Mod C", "1.0", ""));
put(join(projects, "ModC"), { "addon.gproj": gproj("ModC", "CCCCCCCCCCCCCCCC", [V]) });
put(join(projects, "Target"), {
  "addon.gproj": gproj("Target", "AAAAAAAAAAAAAAAA", [V, "BBBBBBBBBBBBBBBB", "EEEEEEEEEEEEEEEE", "FFFFFFFFFFFFFFFF", "CCCCCCCCCCCCCCCC", "0A0A0A0A0A0A0A0A", "DDDDDDDDDDDDDDDD", "AAAAAAAAAAAAAAAA"]),
  "Prefabs/T.et": 'X : "{1000000000000001}Prefabs/V.et" {\n A "{2000000000000001}Prefabs/B.et"\n B "{3000000000000001}Prefabs/Boat.et"\n C "{7777777777777777}Prefabs/Gone.et"\n D "{4000000000000001}Prefabs/T2.et"\n E "{0000000000000000}Prefabs/Unset.et"\n}\n',
  "Prefabs/T2.et": "X {\n}\n",
  "Prefabs/O.et.meta": 'MetaFileClass {\n Name "{5000000000000001}Prefabs/O.et"\n}\n',
  "Prefabs/T2.et.meta": 'MetaFileClass {\n Name "{4000000000000001}Prefabs/T2.et"\n}\n',
  "Scripts/Game/T.c": "class T : E_Used\n{\n\toverride void OnInit() {}\n}\n",
  "Scripts/Game/!Docs/Doc.c": 'string s = "{8888888888888888}Prefabs/DocOnly.et";\n',
  "Scripts/WorkbenchGame/EnfusionMCP/EMCP_X.c": "class EMCP_X\n{\n\tvoid F() { F_Only f; }\n}\n",
});
put(root, { "logs/logs_2026-10-31_10-00-00/console.log": "Engine version 1.8.0.13 (Tools)\n", "elsewhere/.keep": "" });

const config = { gamePath: game, projectPath: projects, workshopPath: ws, addonsDir: join(root, "elsewhere") } as Config;
const ids = (fs: Finding[], id: string) => fs.filter((f) => f.id === id);
const snapshot = (dir: string): string[] => readdirSync(dir, { recursive: true }).map((f) => `${f}|${statSync(join(dir, String(f))).mtimeMs}`).sort();

it("names the target directory and file-only revision without starting a process", () => {
  const dir = join(root, "revision"), gprojPath = join(dir, "addon.gproj");
  put(dir, { "addon.gproj": gproj("Revision", LOBBY_GUID, []) });
  const processes = [execFile, execFileSync, spawn, spawnSync];
  myGamesDir();
  for (const proc of processes) vi.mocked(proc).mockClear();
  const run = () => addonDepsReport({ ...config, projectPath: root }, { gprojPath, scripts: false, searchInstalled: false });
  expect(run().json).toMatchObject({ target: { dir, revision: "not a git checkout" } });
  put(dir, { ".git/HEAD": "ref: refs/heads/task/example\n" });
  expect(run().text).toContain(`${dir} (revision unavailable)`);
  put(dir, { ".git/refs/heads/task/example": "1234567890abcdef1234567890abcdef12345678\n" });
  const revision = "task/example 1234567";
  expect(run().json).toMatchObject({ target: { dir, revision } });
  expect(run().text).toContain(`${dir} (${revision})`);
  for (const proc of processes) expect(proc).not.toHaveBeenCalled();
});
it("uses only the selected lane's newest dated console for Tools version and D8", async () => {
  function lane(name: string, version: string) {
    const dir = join(root, name);
    put(dir, {
      ".emcp-lane": `${name} logsDir\n`,
      "logs_2026-10-31_10-00-00/console.log": `ENGINE : version ${version} RAW_PRIVATE_LOG\n`,
      "logs_2026-10-30_10-00-00/console.log": "ENGINE : version 4.4.0.1\n",
      "logs_zz/console.log": "ENGINE : version 3.3.0.1\n",
    });
    mkdirSync(join(dir, "logs_2026-11-01_10-00-00"));
    const s = lstatSync(dir, { bigint: true });
    return { ...config, lane: name, laneLogs: { root: dir, id: `${s.dev}:${s.ino}` } } as Config;
  }
  const a = lane("W2", "1.9.0.42"), b = lane("W3", "1.7.0.54");
  const version = (cfg: Config, expected: string) => {
    const r = addonDepsReport(cfg, { addonName: "Target", format: "json" });
    expect(r.isError).toBe(false);
    expect(r.text).not.toContain("RAW_PRIVATE_LOG");
    const j = JSON.parse(r.text);
    expect(j.gameVersion).toBe(expected);
    return ids(j.findings, "D8").filter(f => f.level === "warning").map(f => f.text);
  };
  expect(version(a, "1.9.0.42")).toEqual([
    expect.stringContaining("Mod B {BBBBBBBBBBBBBBBB} 1.0 was built for game 1.7.0.54; Workbench here is 1.9.0.42"),
    expect.stringContaining("Mod E {EEEEEEEEEEEEEEEE} 2.0 was built for game 1.8.0.13; Workbench here is 1.9.0.42"),
  ]);
  expect(version(b, "1.7.0.54")).toEqual([expect.stringContaining("Mod E {EEEEEEEEEEEEEEEE} 2.0 was built for game 1.8.0.13; Workbench here is 1.7.0.54")]);
  const active = join(a.laneLogs!.root, "logs_2026-10-31_10-00-00", "console.log");
  const { readFileSync: realRead } = await vi.importActual<typeof import("node:fs")>("node:fs");
  const id = lstatSync(active, { bigint: true });
  let blocked = 0;
  vi.mocked(readFileSync).mockImplementation((file, encoding) => {
    const opened = typeof file === "number" ? fstatSync(file, { bigint: true }) : undefined;
    if (opened?.dev === id.dev && opened.ino === id.ino) {
      blocked++;
      throw Object.assign(new Error("unreadable console fixture"), { code: "EACCES" });
    }
    return realRead(file, encoding);
  });
  try {
    expect(version(a, "")).toEqual([]);
    expect(blocked).toBe(1);
  } finally { vi.mocked(readFileSync).mockImplementation(realRead); }
  writeFileSync(active, "RAW_PRIVATE_LOG, no version\n");
  expect(version(a, "")).toEqual([]);
  const newest = join(a.laneLogs!.root, "logs_2026-11-01_10-00-00", "console.log");
  linkSync(join(b.laneLogs!.root, "logs_2026-10-31_10-00-00", "console.log"), newest);
  expect(version(a, "")).toEqual([]);
  renameSync(a.laneLogs!.root, `${a.laneLogs!.root}-saved`);
  expect(version(a, "")).toEqual([]);
  put(a.laneLogs!.root, { "logs_2026-11-01_10-00-00/console.log": "ENGINE : version 2.1.0.1\n" });
  expect(version(a, "")).toEqual([]);
});

describe("addonDepsReport", () => {
  const r = addonDepsReport(config, { addonName: "Target" });
  const json = r.json as { findings: Finding[]; gameVersion: string; dependencies: Array<{ guid: string; refs: number; scriptNames: string[] | null; notes: string[] }>; refs: Record<string, number>; loadOrder: Array<{ name: string }> };
  const f = json.findings;
  const row = (g: string) => json.dependencies.find((d) => d.guid === g)!;

  it("raises every finding from D1 to D11 on the fixture stack", () => {
    expect(r.isError).toBe(false);
    expect([...new Set(f.map((x) => x.id))].sort()).toEqual(["D1", "D10", "D11", "D2", "D3", "D4", "D5", "D6", "D7", "D8", "D9"]);
    expect(ids(f, "D1")[0].text).toMatch(/\{DDDDDDDDDDDDDDDD\} \(Mod D\) is not installed/);
    expect(ids(f, "D2")).toEqual([expect.objectContaining({ level: "blocker", text: expect.stringMatching(/Mod U \{9999999999999999\}.*1 refs.*Prefabs\/Boat\.et in Prefabs\/T\.et/) })]);
    expect(ids(f, "D3").map((x) => [x.level, x.text])).toEqual([
      ["warning", expect.stringContaining("{7777777777777777}Prefabs/Gone.et in Prefabs/T.et")],
      ["info", "1 dangling refs in !Docs folders (not counted above)"],
    ]);
    expect(ids(f, "D6")[0].text).toBe("Dependency cycle: Target -> Target");
    expect(ids(f, "D7").map((x) => [x.level, x.text.slice(0, 5)])).toEqual([["warning", "Mod B"], ["info", "Mod F"]]);
    expect(ids(f, "D8").map((x) => x.level)).toEqual(["warning", "info"]);
    expect(ids(f, "D8")[0].text).toContain("Mod B {BBBBBBBBBBBBBBBB} 1.0 was built for game 1.7.0.54; Workbench here is 1.8.0.13");
    expect(json.gameVersion).toBe("1.8.0.13");
    expect(ids(f, "D9")[0].text).toMatch(/^1 resource GUID shipped by Mod B < Mod F/);
    expect(ids(f, "D10")[0].text).toContain(join(ws, "ModC_CCCCCCCCCCCCCCCC"));
    expect(ids(f, "D11")[0].text).toMatch(/^ModC \{CCCCCCCCCCCCCCCC\} is only in/);
    expect(f.findIndex((x) => x.level !== "blocker")).toBe(f.filter((x) => x.level === "blocker").length);
  });

  it("counts refs per dependency and checks script use only where refs found none", () => {
    expect(json.refs).toMatchObject({ guids: 6, total: 6, own: 1, closure: 2, undeclared: 1, dangling: 2 });
    expect([row(V).refs, row("BBBBBBBBBBBBBBBB").refs]).toEqual([1, 1]);
    expect(row("BBBBBBBBBBBBBBBB").scriptNames).toBeNull();
    expect(row("BBBBBBBBBBBBBBBB").notes).toEqual(expect.arrayContaining(["D5", "D7", "D8"]));
    expect(row("EEEEEEEEEEEEEEEE")).toMatchObject({ refs: 0, scriptNames: ["E_Used"], notes: [] });
    expect(row("FFFFFFFFFFFFFFFF")).toMatchObject({ scriptNames: [], notes: expect.arrayContaining(["D4"]) });
    expect(row("0A0A0A0A0A0A0A0A")).toMatchObject({ refs: 0, overrides: 1, scriptNames: null, notes: [] });
    expect(row("AAAAAAAAAAAAAAAA")).toMatchObject({ source: "itself", notes: ["D6"] });
    expect(json.loadOrder.map((a) => a.name)).toEqual(["ArmaReforger", "Mod B", "Mod E", "Mod F", "ModC", "Mod O", "Target"]);
    expect(r.text).toMatch(/^addon_deps Target \{AAAAAAAAAAAAAAAA\}/);
    expect(r.text).toContain("Load order (dependencies first");
  });

  it("limits refs to files, prints JSON on request and writes nothing", () => {
    const before = snapshot(root);
    const sub = addonDepsReport(config, { addonName: "Target", files: ["Prefabs/T2.et"], scripts: false, format: "json" });
    const j = JSON.parse(sub.text);
    expect(j.refs.total).toBe(0);
    expect(j.findings.map((x: Finding) => x.id)).not.toContain("D2");
    expect(j.findings.map((x: Finding) => x.id)).not.toContain("D4");
    expect(addonDepsReport(config, { addonName: "Target", files: ["Prefabs/T2.et"] }).text).toContain("files set: script use and D4 skipped");
    expect(snapshot(root)).toEqual(before);
  });

  it("samePath (D11) compares real paths: a junction to the folder is the same folder", () => {
    const holder = mkdtempSync(join(tmpdir(), "emcp-deps-link-"));
    try {
      const link = join(holder, "ProjectsLink");
      symlinkSync(projects, link, "junction");
      expect(samePath(link, projects)).toBe(true);
      expect(samePath(link, ws)).toBe(false);
      expect(samePath("bad\0path", "bad\0path")).toBe(true);
      expect(samePath("bad\0path", "other\0path")).toBe(false);
      expect(samePath(join(root, "no", "such"), join(root, "NO", "such"))).toBe(process.platform === "win32");
    } finally {
      rmSync(holder, { recursive: true, force: true });
    }
  });

  it("names the missing addon and a missing Workshop cache", () => {
    expect(addonDepsReport(config, { addonName: "Nope" })).toMatchObject({ isError: true, text: `Addon not found. Pass addonName (a folder under ${projects}) or gprojPath.` });
    expect(addonDepsReport({ ...config, workshopPath: join(root, "none") }, { addonName: "Target" }).text).toBe(`Workshop cache not found at ${join(root, "none")}; set ENFUSION_WORKSHOP_PATH`);
  });
});
