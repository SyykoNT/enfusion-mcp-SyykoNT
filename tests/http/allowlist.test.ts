import { afterAll, afterEach, describe, it, expect, vi } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import {
  PINNED_PROFILE_TOOLS as PINNED, PINNED_PROFILE_WRITERS, PINNED_WITHOUT_WRITE_ROOTS,
} from "../helpers/profile-tools.js";
import { buildRdb, buildTestPak } from "../pak/test-pak.js";

const root = mkdtempSync(join(tmpdir(), "emcp-allow-"));
process.env.USERPROFILE = process.env.HOME = join(root, "home");
for (const k of Object.keys(process.env)) if (k.startsWith("ENFUSION_")) delete process.env[k];
process.env.ENFUSION_WB_AUTOWATCH = "off";

const ran = vi.hoisted(() => [] as string[]);
const gate = vi.hoisted(() => ({ writersToo: false }));
vi.mock("../../src/http/allowlist.js", async (o) => {
  const mod = await o<typeof import("../../src/http/allowlist.js")>();
  return { ...mod, profileTools: (...a: Parameters<typeof mod.profileTools>) => (gate.writersToo ? a[0] : mod.profileTools(...a)) };
});

const rows = vi.hoisted(() => vi.fn<() => {pid:number;cmd:string}[]>(() => []));
vi.mock("../../src/utils/workbench-proc.js", async o => ({ ...await o<typeof import("../../src/utils/workbench-proc.js")>(), readImageRowsSync: rows }));
const { registerTools } = await import("../../src/server.js");
const { loadConfig } = await import("../../src/config.js");
const { PROFILE_TOOLS, TOOL_TABLE } = await import("../../src/http/allowlist.js");
const { assertWritable } = await import("../../src/utils/safe-path.js");
const { serverInstructions } = await import("../../src/server-instructions.js");

const before62: { all: string[]; coalition: string[] } = JSON.parse(readFileSync(new URL("./tools-62b6531.json", import.meta.url), "utf-8"));
const ADDED = ["coalition_pr_synopsis", "mission_border", "mission_qa_lint", "audio_inspect", "capture_screenshot", "capture_sequence", "capture_viewport", "capture_windows", "script_check", "wb_control_action", "wb_controls", "wb_dialog_action", "wb_dialogs", "wb_layout_preview", "wb_native_probe", "wb_play_test", "wb_texture_import", "workshop_lookup", "workshop_publish", "world_diff"];
const COALITION_ADDED = ["coalition_pr_synopsis", "mission_border", "mission_qa_lint", "mission_test_addon"];
const now = [...before62.all, ...ADDED, "layer_edit", "mission_test_addon"].sort();
const RUNTIME = ["runtime_call", "runtime_inspect", "wb_diag_menu"];
const nowRuntime = [...now, ...RUNTIME].sort();
const listed = PROFILE_TOOLS.map((t) => t.name);
const EDIT_EXISTING = ["animation_graph", "config_override", "economy", "prefab"];
const MULTI = ["menu_create", "scenario_create_conflict"];
const WRITE_CASES = [
  "animation_graph", "config_create", "config_override", "economy", "gamemode_scaffold", "layout_create", "layout_recipe",
  "menu_create", "prefab", "scenario_create_conflict", "script_create", "server_config",
];

const XP = "Configs/Campaign/XPRewards.conf";
const data = join(root, "game", "addons", "data");
mkdirSync(data, { recursive: true });
writeFileSync(join(data, "resourceDatabase.rdb"), buildRdb({ [XP]: "E6FC4537B53EA00B" }));
writeFileSync(
  join(data, "data.pak"),
  buildTestPak([{ path: XP, content: 'SCR_XPRewardConfig {\n m_aRewards {\n  SCR_XPRewardInfo "{1111111111111111}" {\n   m_eRewardID KILL\n   m_iRewardXP 10\n  }\n }\n}\n', compress: false }])
);
const projects = join(root, "projects");
function addon(dir: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "addon.gproj"), 'GameProject {\n ID "T"\n GUID "2222222222222222"\n}\n');
  return dir;
}
const inside = addon(join(projects, "Inside"));
const outside = addon(join(root, "elsewhere", "Outside"));

const INHERITED = ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf", "__defineGetter__"];
const refusalOf = (name: string) => ({ isError: true, text: expect.stringContaining(`Tool ${name} is not available in profile sessions; use a stdio session`) });

const base = (extra: Partial<Config> = {}): Config => ({ ...loadConfig(), projectPath: projects, gamePath: join(root, "game"), workbenchPath: join(root, "no-workbench"), workbenchPort: 1, ...extra });
const profiled = (extra: Partial<Config> = {}) => base({ profile: "a", writeRoots: [projects], ...extra });

const open: Client[] = [];
async function session(config: Config, writersToo = false) {
  const server = new McpServer({ name: "t", version: "0" }, { instructions: serverInstructions(config) });
  const register = server.registerTool.bind(server) as (...a: unknown[]) => never;
  server.registerTool = ((name: string, def: unknown, handler: (...a: unknown[]) => unknown) =>
    register(name, def, (...a: unknown[]) => (ran.push(name), handler(...a)))) as typeof server.registerTool;
  gate.writersToo = writersToo;
  registerTools(server, config);
  gate.writersToo = false;
  const client = new Client({ name: "t", version: "0" });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await server.connect(far);
  await client.connect(near);
  open.push(client);
  return client;
}
afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.close()));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function runtimeSession(config: Config) {
  process.env.ENFUSION_RUNTIME_CALLS = "1";
  const opened = session(config);
  delete process.env.ENFUSION_RUNTIME_CALLS;
  return opened;
}

const names = async (c: Client) => (await c.listTools()).tools.map((t) => t.name).sort();
async function call(c: Client, name: string, args: Record<string, unknown> = {}) {
  try {
    const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { isError: !!r.isError, text: r.content.map((x) => x.text).join("\n") };
  } catch (e) {
    return { isError: true, text: (e as Error).message };
  }
}
const snap = (dir: string): Record<string, string> =>
  Object.fromEntries(
    readdirSync(dir, { recursive: true })
      .map(String)
      .sort()
      .map((f) => [f, statSync(join(dir, f)).isFile() ? readFileSync(join(dir, f)).toString("base64") : "dir"])
  );

describe("the registered set", () => {
  it("PROFILE_TOOLS is sorted, frozen, unique, and every entry names its outputs", () => {
    expect(listed).toEqual([...new Set(listed)].sort());
    expect(Object.isFrozen(PROFILE_TOOLS)).toBe(true);
    for (const t of PROFILE_TOOLS) expect([Object.isFrozen(t), t.reason.startsWith("reply text")], t.name).toEqual([true, true]);
    expect(listed).toEqual(PINNED);
    expect(PINNED).toHaveLength(26);
    expect(listed).toHaveLength(PINNED.length);
  });

  it("I1 S13 a profile session lists exactly the pinned tools, with write roots or without, COALITION tools on or off", async () => {
    for (const writeRoots of [[projects], [], undefined]) {
      for (const coalitionTools of [true, false]) {
        expect(await names(await session(profiled({ writeRoots, coalitionTools }))), `${writeRoots} ${coalitionTools}`).toEqual(writeRoots?.length ? PINNED : PINNED_WITHOUT_WRITE_ROOTS);
      }
    }
  });

  it("I2 without a profile every tool registers: those at 62b6531 and the ones added since", async () => {
    expect(before62.all).toHaveLength(82);
    expect(await names(await session(base({ coalitionTools: true })))).toEqual(now);
    expect(await names(await session(base({ coalitionTools: false })))).toEqual(now.filter((n) => ![...before62.coalition, ...COALITION_ADDED].includes(n)));
    expect(await names(await session(base({ coalitionTools: true, writeRoots: [] })))).toEqual(now);
  });

  it("I2 without a profile, ENFUSION_RUNTIME_CALLS=1 adds the three runtime tools", async () => {
    expect(await names(await runtimeSession(base({ coalitionTools: true })))).toEqual(nowRuntime);
    expect(await names(await runtimeSession(base({ coalitionTools: false })))).toEqual(nowRuntime.filter((n) => ![...before62.coalition, ...COALITION_ADDED].includes(n)));
  });

  it.each<[string, Record<string, unknown>]>([
    ["wb_diag_menu", {}],
    ["wb_diag_menu", { nope: 1 }],
    ["runtime_inspect", {}],
    ["runtime_inspect", { nope: 1 }],
    ["runtime_call", {}],
    ["runtime_call", { nope: 1 }],
    ["runtime_call", { args: [{ nope: 1 }] }],
  ])("I3 with ENFUSION_RUNTIME_CALLS=1, %s %j is refused for a profile session and runs no handler", async (name, args) => {
    const c = await runtimeSession(profiled({ coalitionTools: true }));
    expect(await names(c)).toEqual(PINNED);
    ran.length = 0;
    expect(await call(c, name, args)).toEqual(refusalOf(name));
    expect(ran).toEqual([]);
  });

  it("with ENFUSION_RUNTIME_CALLS=1 a stdio session keeps the runtime hook", async () => {
    const c = await runtimeSession(base());
    ran.length = 0;
    expect(await call(c, "runtime_call", { nope: 1 })).toEqual({ isError: true, text: expect.stringContaining("arguments: unexpected key") });
    expect(ran).toEqual([]);
  });

  it("A3 only explicit roots add writers", async () => {
    const withRoots = await names(await session(profiled()));
    expect(withRoots).toEqual(PINNED);
    expect(await names(await session(profiled({ profile: "b", writeRoots: undefined })))).toEqual(PINNED_WITHOUT_WRITE_ROOTS);
  });

  it.each(EDIT_EXISTING)("profiles with write roots cannot list or call %s", async (name) => {
    const a = await session(profiled({ lane: "W1" }));
    const b = await session(profiled({ profile: "b", lane: "W1", writeRoots: [outside] }));
    for (const [client, projectPath] of [[a, inside], [b, outside]] as const) {
      expect(await names(client), projectPath).not.toContain(name);
      ran.length = 0;
      expect(await call(client, name, { ...WRITES[name], projectPath }), projectPath).toEqual(refusalOf(name));
      expect(ran, projectPath).toEqual([]);
    }
    expect(PINNED).not.toContain(name);
  });

  it.each([...now.filter((n) => !PINNED.includes(n)), ...INHERITED])("I3 %s is refused as not available in profile sessions, and runs no handler", async (name) => {
    const c = await session(profiled({ coalitionTools: true }));
    expect(await names(c)).not.toContain(name);
    ran.length = 0;
    const args = Object.hasOwn(WRITES, name) ? { ...WRITES[name], projectPath: inside } : {};
    expect(await call(c, name, args)).toEqual(refusalOf(name));
    expect(ran).toEqual([]);
  });

  it("registers wb_launch with profile-specific help and refuses a missing project", async () => {
    const c = await session(profiled());
    const t = (await c.listTools()).tools.find((t) => t.name === "wb_launch");
    expect(t?.inputSchema.properties?.gprojPath).toMatchObject({ description: expect.stringContaining("inside its writeRoots") });
    const r = await call(c, "wb_launch");
    expect(r).toEqual({ isError: true, text: expect.stringMatching(/^\*\*Refused\*\*[\s\S]*Pass gprojPath/) });
  });

  it("I3 the refusal is for profile sessions only, and a listed tool still runs", async () => {
    ran.length = 0;
    await call(await session(profiled()), "log_sessions");
    await call(await session(base()), "wb_cleanup");
    expect(ran).toEqual(["log_sessions", "wb_cleanup"]);
    expect((await call(await session(base()), "no_such_tool")).text).toContain("Tool no_such_tool not found");
  });

  it("answers the log readers on a profile lane that may not act", async () => {
    const c = await session(profiled({ lane: "W2" }));
    ran.length = 0;
    await call(c, "log_read", { source: "unknown" });
    await call(c, "log_watch", { source: "path" });
    await call(c, "script_errors", { logPath: join(root, "missing.log") });
    expect(ran).toEqual(["log_read", "log_watch", "script_errors"]);
  });

  it("the instructions say a profile session has a tool list, and only then", () => {
    expect(serverInstructions(profiled())).toContain("only the tools on the profile tool list are registered");
    expect(serverInstructions(profiled()).length).toBeLessThan(4096);
    expect(serverInstructions(base())).not.toContain("profile tool list");
  });

  it("D3 docs/TOOLS.md marks every tool as in PROFILE_TOOLS or not, and every tool has a lane class", async () => {
    const every = [...new Set([...(await names(await runtimeSession(base({ coalitionTools: true })))), ...(await names(await runtimeSession(profiled({ coalitionTools: true }))))])].sort();
    for (const name of [...ADDED, ...RUNTIME]) expect(every, name).toContain(name);
    expect(pinProblems(every, TOOL_TABLE, DOC)).toEqual([]);
    expect(TOOL_TABLE.find(t => t.name === "coalition_pr_synopsis")).toMatchObject({lane:"none"});
    expect(TOOL_TABLE.find(t => t.name === "mission_border")).toMatchObject({lane:"none"});
    expect(TOOL_TABLE.find(t => t.name === "layer_edit")).toEqual({ name: "layer_edit", lane: "acting" });
    expect(TOOL_TABLE.find(t => t.name === "mission_qa_lint")).toMatchObject({lane:"none"});
    expect(docRows(DOC).map((r) => r.slice(0, 2))).toEqual(every.map((n) => [n, listed.includes(n) ? "yes" : "no"]));
    expect(TOOL_TABLE.map((t) => t.name)).toEqual(every);

    expect(pinProblems([...every, "zz_new"], TOOL_TABLE, DOC)).toContain("zz_new: no lane class");
    expect(pinProblems(every, [...TOOL_TABLE, { name: "zz_gone", lane: "none" }], DOC)).toContain("zz_gone: not registered");
    const closeRow = "| `wb_close` | yes | lifted: own check |";
    expect(pinProblems(every, TOOL_TABLE, DOC.replace(closeRow, "| `wb_close` | yes |"))).toEqual(["wb_close: docs/TOOLS.md lane undefined, table lifted: own check"]);
    expect(pinProblems(every, TOOL_TABLE, DOC.replace(closeRow, "| `wb_close` | yes | read |"))).toEqual(["wb_close: docs/TOOLS.md lane read, table lifted: own check"]);
    const half = TOOL_TABLE.map((t) => (t.name === "wb_save" ? { name: t.name, lane: t.lane } : t));
    expect(pinProblems(every, half, DOC.replace("| `wb_save` | no | lifted: writes files |", "| `wb_save` | no | lifted |"))).toEqual(["wb_save: lifted without net only, writes files or own check"]);
    const bare = TOOL_TABLE.map((t) => (t.name === "wb_save" ? { name: t.name, lane: undefined as unknown as string } : t));
    expect(pinProblems(every, bare, DOC.replace("| `wb_save` | no | lifted: writes files |", "| `wb_save` | no |"))).toEqual(["wb_save: no lane class"]);
  });
});

it.each([
  { lane: undefined, profile: undefined },
  { lane: "W1", profile: undefined },
  { lane: "W2", profile: undefined },
  { lane: "W2", profile: "restricted" },
])("dispatches workshop_lookup on $lane with profile $profile", async ({ lane, profile }) => {
  const client = await session(base({ lane, profile, addonsDir: projects, workshopPath: undefined, packedPath: projects }));
  expect(await names(client)).toEqual(expect.arrayContaining(["addon_deps", "workshop_lookup"]));
  expect(TOOL_TABLE.find((t) => t.name === "workshop_lookup")).toMatchObject({ lane: "none" });
  const reply = await call(client, "workshop_lookup", { guid: "2222222222222222" });
  expect(reply).toMatchObject({ isError: false, text: expect.stringContaining("Search verdict: complete.") });
  expect(reply.text).toContain("Present in root: loose addons");
  expect(await call(client, "workshop_lookup", { guid: 42 })).toMatchObject({ isError: true });
});

const DOC = readFileSync(new URL("../../docs/TOOLS.md", import.meta.url), "utf-8");
const docRows = (doc: string) => [...doc.matchAll(/^\| `([a-z_]+)` \| (yes|no) \|(?: (none|read|acting|lifted(?:: (?:net only|writes files|own check))?) \|)?\r?$/gm)].map((m) => [m[1], m[2], m[3]]);
function pinProblems(registered: string[], table: readonly { name: string; lane: string; writes?: string }[], doc: string): string[] {
  const lanes = new Map(table.map((t) => [t.name, t.writes ? `${t.lane}: ${t.writes}` : t.lane]));
  const documented = new Map(docRows(doc).map((r) => [r[0], r[2]]));
  const classed = (n: string) => ["none", "read", "acting", "lifted: net only", "lifted: writes files", "lifted: own check"].includes(lanes.get(n)!);
  return [
    ...registered.filter((n) => !classed(n)).map((n) => (lanes.get(n) === "lifted" ? `${n}: lifted without net only, writes files or own check` : `${n}: no lane class`)),
    ...table.filter((t) => !registered.includes(t.name)).map((t) => `${t.name}: not registered`),
    ...registered.filter((n) => classed(n) && documented.get(n) !== lanes.get(n)).map((n) => `${n}: docs/TOOLS.md lane ${documented.get(n)}, table ${lanes.get(n)}`),
  ];
}

const mob = (name: string) => ({ name, position: "100 0 100", faction: "US", type: "MOB" });
const WRITES: Record<string, Record<string, unknown>> = {
  animation_graph: { action: "author", vehicleName: "WTT_Car" },
  config_create: { configType: "faction", name: "WTT_Faction" },
  config_override: { action: "set", path: XP, edits: [{ property: "m_iRewardXP", value: "1" }] },
  economy: { action: "set", category: "xp", multiplier: 2 },
  gamemode_scaffold: { action: "create", features: ["battle_prep"] },
  layout_create: { name: "WTT_Hud", layoutType: "hud" },
  layout_recipe: { action: "create", recipe: "info_panel", name: "WTT_Info" },
  menu_create: { action: "create", className: "WTT_Menu" },
  prefab: { action: "create", name: "WTT_Prefab", prefabType: "generic", includeAncestry: false },
  scenario_create_conflict: { scenarioName: "WTT_Scn", worldName: "Arland", bases: [mob("A"), mob("B")] },
  script_create: { className: "WTT_Script", scriptType: "component" },
  server_config: { name: "T" },
};

describe("each write tool under a profile, registered for the test", () => {
  it("has a case here", () => {
    expect(Object.keys(WRITES).sort()).toEqual(WRITE_CASES);
  });

  it.each(Object.keys(WRITES))("I4 I5 %s writes inside the write roots and is refused outside them and for a protected addon", async (name) => {
    const target = addon(join(projects, `In_${name}`));
    const c = await session(profiled(), true);
    const was = snap(target);
    const ok = await call(c, name, { ...WRITES[name], projectPath: target });
    expect(ok.isError, ok.text).toBe(false);
    expect(Object.keys(snap(target)).length, ok.text).toBeGreaterThan(Object.keys(was).length);

    const away = snap(outside);
    const refused = await call(c, name, { ...WRITES[name], projectPath: outside });
    expect(refused.text).toMatch(/is outside every folder in writeRoots of profile "a"/);
    expect(snap(outside)).toEqual(away);

    const own = snap(inside);
    const prot = await call(await session(profiled({ protectedAddons: ["Inside"] }), true), name, { ...WRITES[name], projectPath: inside });
    expect(prot.text).toMatch(/is protected/);
    expect(snap(inside)).toEqual(own);
  });
});

describe.runIf(process.platform === "win32")("registered writer path spelling", () => {
  it.each(["projectPath", "modName"])("stdio accepts on-disk case differences in %s and parent folders", async route => {
    const folder = `Spell_${route}`, dir = addon(join(projects, folder));
    mkdirSync(join(dir, "sCRIPTS", "gAME"), { recursive: true });
    const target = route === "projectPath" ? { projectPath: dir[0].toLowerCase() + dir.slice(1) } : { modName: folder.toLowerCase() };
    const r = await call(await session(base()), "script_create", { ...WRITES.script_create, ...target });
    expect(r.isError, r.text).toBe(false);
    expect(readdirSync(join(dir, "sCRIPTS", "gAME"))).toEqual(["WTT_Script.c"]);
  });
  it.each(["addon", "ancestor"])("stdio refuses a junction at the %s", async level => {
    const dir = addon(join(projects, `Linked_${level}`)), link = join(root, `alias_${level}`);
    symlinkSync(level === "addon" ? dir : projects, link, "junction");
    const projectPath = level === "addon" ? link : join(link, `Linked_${level}`);
    const r = await call(await session(base()), "server_config", { ...WRITES.server_config, projectPath });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(`Refused: linked parent: ${link}`);
    expect(readdirSync(dir)).toEqual(["addon.gproj"]);
  });
  it.each(["a", "b"])("profile %s still refuses differently spelled roots", async profile => {
    const dir = addon(join(projects, `Strict_${profile}`));
    const c = await session(profiled({ profile, writeRoots: [join(projects, `strict_${profile}`)] }));
    const r = await call(c, "server_config", { ...WRITES.server_config, projectPath: dir });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("writeRoots");
    expect(readdirSync(dir)).toEqual(["addon.gproj"]);
  });
});

describe.each(PINNED_PROFILE_WRITERS)("registered writer %s", name => {
  it("checks the calling profile, lane, inventory and destination", async () => {
    const dir = addon(join(projects, `Registered_${name}`));
    const args = { ...WRITES[name], projectPath: dir };
    const a = await session(profiled({lane:"W1"})), b = await session(profiled({profile:"b", writeRoots:[outside]}));
    for (const c of [a,b]) expect(await names(c)).toContain(name);
    expect((await call(b,name,args)).text).toContain("outside every folder");
    for (const writeRoots of [[], undefined]) {
      const c = await session(profiled({writeRoots}));
      expect(await names(c)).not.toContain(name); ran.length = 0;
      expect(await call(c,name,args)).toEqual({ isError: true, text: expect.stringContaining(`Tool ${name} requires a profile with writeRoots or a stdio session.`) }); expect(ran).toEqual([]);
    }
    for (const lane of ["W2","W3","W4"]) {
      const c = await session(profiled({lane})); expect(await names(c)).toContain(name); ran.length = 0;
      expect((await call(c,name,args)).text).toContain(`lane ${lane}`); expect(ran).toEqual([]);
    }
    for (const inventory of [() => {throw Error("unreadable");}, () => [{pid:77,cmd:`wb -gproj "${join(dir,"addon.gproj")}"`}]] ) {
      rows.mockImplementationOnce(inventory); const r = await call(a,name,args);
      expect(r.isError,r.text).toBe(true); expect(r.text).toMatch(/Workbench/);
    }
    if (["layout_recipe","gamemode_scaffold","menu_create"].includes(name)) expect((await call(a,name,{action:"list"})).isError).toBe(false);
    if (name === "scenario_create_conflict") {
      const preview = await call(a,name,WRITES[name]);
      expect(preview).toEqual({ isError: true, text: expect.stringContaining("Generated conflict scenario (not written)") });
    }
    expect(Object.keys(snap(dir))).toEqual(["addon.gproj"]);
    const success = await call(a,name,args); expect(success.isError,success.text).toBe(false);
    const f = Object.entries(snap(dir)).find(([p,v]) => p !== "addon.gproj" && v !== "dir")![0];
    const before = snap(dir); expect((await call(a,name,args)).isError).toBe(true); expect(snap(dir)).toEqual(before);
    const linkDir = addon(join(projects, `Dangling_${name}`));
    mkdirSync(dirname(join(linkDir,f)), {recursive:true});
    symlinkSync(join(linkDir,"absent"),join(linkDir,f),"junction");
    expect((await call(a,name,{...args,projectPath:linkDir})).isError).toBe(true);
    expect(readlinkSync(join(linkDir,f))).toBe(join(linkDir,"absent"));
    expect(existsSync(join(linkDir,"absent"))).toBe(false);
    const stdio = await session(base()); expect(await names(stdio)).toContain(name);
    const stdioDir = addon(join(projects,`Stdio_${name}`));
    const stdioArgs = {...args,projectPath:stdioDir};
    const plain = await call(stdio,name,stdioArgs); expect(plain.isError,plain.text).toBe(false);
    if (MULTI.includes(name)) {
      const stdioBefore = snap(stdioDir);
      expect((await call(stdio,name,stdioArgs)).isError).toBe(true);
      expect(snap(stdioDir)).toEqual(stdioBefore);
    }
  });
});

const BATCHES = [
  { name: "menu_create", paths: ["scripts/Game/UI/WTT_Menu.c", "UI/layouts/Menus/WTT_Menu.layout"] },
  { name: "scenario_create_conflict", paths: [
    "Missions/WTT_Scn.conf", "Missions/WTT_Scn.conf.meta", "Worlds/WTT_Scn.ent", "Worlds/WTT_Scn.ent.meta",
    ...["default", "Bases", "Defenders", "CAH", "AmbientVehicles", "AmbientPatrols_SEEDING"].map(p => `Worlds/WTT_Scn_Layers/${p}.layer`),
  ] },
];
describe.each(BATCHES)("registered batch $name", ({ name, paths }) => {
  const args = name === "menu_create" ? WRITES[name] : {
    ...WRITES[name], civVehicleCount: 1, seedingEnabled: true,
    bases: [mob("A"), mob("B"), { ...mob("Major"), type: "major" }],
  };
  const first = paths[0], last = paths.at(-1)!;
  const listing = (dir: string) => readdirSync(dir, { recursive: true, withFileTypes: true })
    .map(e => relative(dir, join(e.parentPath, e.name)).split(sep).join("/")).sort();
  const invoke = (c: Client, dir: string, extra = {}) => call(c, name, { ...args, projectPath: dir, ...extra });

  it("uses each caller's roots in both directions and writes every output", async () => {
    const a = await session(profiled({ lane: "W1" }));
    const b = await session(profiled({ profile: "b", lane: "W1", writeRoots: [dirname(outside)] }));
    const da = addon(join(projects, `Batch_${name}`));
    const db = addon(join(dirname(outside), `Batch_${name}`));
    expect(await invoke(a,db)).toMatchObject({isError:true,text:expect.stringContaining("outside every folder")});
    expect(await invoke(b,da)).toMatchObject({isError:true,text:expect.stringContaining("outside every folder")});
    for (const [c, dir] of [[a,da],[b,db]] as const) {
      expect(listing(dir)).toEqual(["addon.gproj"]);
      const r = await invoke(c,dir);
      expect(r.isError, r.text).toBe(false);
      const files = listing(dir).filter(p => lstatSync(join(dir,p)).isFile());
      expect(files).toEqual(["addon.gproj", ...paths].sort());
      for (const path of paths) expect(r.text).toContain(path);
    }
  });

  it.each(paths)("preflights the whole batch when only %s exists", async blocked => {
    const dir = addon(mkdtempSync(join(projects, "preflight-")));
    const path = join(dir, blocked);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "keep");
    const before = snap(dir);
    const r = await invoke(await session(profiled({lane:"W1"})),dir);
    expect(r).toMatchObject({ isError: true, text: expect.stringContaining(`File already exists: ${path}`) });
    expect(snap(dir)).toEqual(before);
  });

  it.for(["folder", "junction", "dangling junction", "file symlink"])("preflights a late %s without touching it or its target", async (kind, ctx) => {
    const dir = addon(mkdtempSync(join(projects,"entry-")));
    const path = join(dir,last);
    const dest = kind === "junction" ? outside : kind === "file symlink" ? join(outside,"addon.gproj") : join(outside,"absent");
    mkdirSync(dirname(path), { recursive: true });
    if (kind === "folder") mkdirSync(path);
    else try { symlinkSync(dest,path,kind === "file symlink" ? "file" : "junction"); }
    catch (e) {
      if (kind === "file symlink" && (e as NodeJS.ErrnoException).code === "EPERM") return ctx.skip("file symlinks require privilege");
      throw e;
    }
    const before = listing(dir), away = snap(outside), identity = lstatSync(path,{bigint:true}).ino;
    const r = await invoke(await session(profiled({lane:"W1"})),dir);
    expect(r.isError,r.text).toBe(true);
    expect(r.text).toContain(path);
    expect(r.text).toMatch(kind === "folder" ? /File already exists/ : kind === "dangling junction" ? /link that leads nowhere/ : /outside the addon/);
    expect(listing(dir)).toEqual(before);
    expect(snap(outside)).toEqual(away);
    expect(lstatSync(path,{bigint:true}).ino).toBe(identity);
    if (kind !== "folder") expect(readlinkSync(path)).toBe(dest);
  });

  it.for(["outside", "handler", "case"])("refuses a %s parent without any writes", async (kind,ctx) => {
    if (kind === "case" && process.platform !== "win32") return ctx.skip("case-variant spelling needs Windows");
    const dir = addon(mkdtempSync(join(projects,"parent-")));
    const path = dirname(join(dir,last));
    const dest = kind === "outside" ? outside : join(dir,"Scripts","WorkbenchGame","EnfusionMCP");
    if (kind !== "case") {
      mkdirSync(dest, { recursive: true });
      mkdirSync(dirname(path), { recursive: true });
      symlinkSync(dest,path,"junction");
    }
    const watched = kind === "case" ? outside : dest;
    const before = listing(dir), away = snap(watched);
    const c = await session(profiled({lane:"W1", ...(kind === "case" ? {writeRoots:[dir.toUpperCase()]} : {})}));
    const r = await invoke(c,dir);
    expect(r.isError,r.text).toBe(true);
    expect(r.text).toMatch(kind === "case" ? /writeRoots/ : kind === "handler" ? /MCP handler folder/ : /outside/);
    expect(listing(dir)).toEqual(before);
    expect(snap(watched)).toEqual(away);
  });

  it.each(["folder","ID","GUID"])("refuses a protected %s", async kind => {
    const dir = addon(mkdtempSync(join(projects, "protected-")));
    const c = await session(profiled({ lane:"W1", protectedAddons:[kind === "folder" ? basename(dir) : kind === "ID" ? "T" : "2222222222222222"] }));
    expect(await invoke(c,dir)).toMatchObject({isError:true,text:expect.stringContaining("is protected")});
    expect(listing(dir)).toEqual(["addon.gproj"]);
  });

  it.runIf(process.platform === "win32")("refuses an addon open in another profile or lane", async () => {
    const dir = addon(mkdtempSync(join(projects, "open-")));
    const c = await session(profiled({ lane:"W1" }));
    for (const [idx, exe] of ["ArmaReforgerWorkbenchSteamDiag.exe","Workbench-W2.exe"].entries()) {
      const pid = 77 + idx;
      rows.mockReturnValueOnce([{ pid, cmd:`"${join(root,exe)}" -gproj "${join(dir,"addon.gproj")}" -addonsDir "${projects}"` }]);
      expect(await invoke(c,dir)).toMatchObject({isError:true,text:expect.stringContaining(`Workbench PID ${pid} has this addon open`)});
      expect(listing(dir)).toEqual(["addon.gproj"]);
    }
  });

  it.each(["existing parent","missing parent","late destination"])("refuses to write through a changed %s", async kind => {
    const dir = addon(mkdtempSync(join(projects, "race-")));
    const parent = dirname(join(dir, last)), dest = join(dir,last);
    mkdirSync(kind === "missing parent" ? dirname(parent) : parent, {recursive:true});
    const c = await session(profiled({lane:"W1"}));
    const away = snap(outside);
    rows.mockReturnValueOnce([]).mockImplementationOnce(() => {
      if (kind === "late destination") writeFileSync(dest,"foreign");
      else {
        if (kind === "existing parent") renameSync(parent,parent+"-old");
        symlinkSync(outside,parent,"junction");
      }
      return [];
    });
    const r = await invoke(c,dir);
    expect(r.isError,r.text).toBe(true);
    expect(r.text).toMatch(kind === "late destination" ? /already exists/ : /Parent changed|EEXIST/);
    expect(snap(outside)).toEqual(away);
    if (kind === "late destination") expect(readFileSync(dest,"utf8")).toBe("foreign");
    else expect(readlinkSync(parent)).toBe(outside);
  });

  it.each([false,true])("leaves a partial batch intact (replacement: %s)", async replace => {
    const dir = addon(mkdtempSync(join(projects,"partial-")));
    const path = join(dir,first), original = replace ? path+".old" : path;
    const c = await session(profiled({lane:"W1"}));
    const away = snap(outside);
    let written: Buffer | undefined, stamp: string | undefined;
    rows.mockImplementation(() => {
      if (!existsSync(path)) return [];
      written = readFileSync(path);
      stamp = statSync(path,{bigint:true}).mtime.toISOString();
      if (replace) {
        renameSync(path,original);
        writeFileSync(path,"foreign");
      }
      throw Error("injected after one create");
    });
    let r;
    try { r = await invoke(c,dir); }
    finally { rows.mockReset().mockReturnValue([]); }
    expect(r.isError,r.text).toBe(true);
    expect(r.text).toContain("injected after one create");
    expect(written?.length).toBeGreaterThan(0);
    expect(readFileSync(original)).toEqual(written);
    expect(listing(dir).filter(p => lstatSync(join(dir,p)).isFile())).toEqual(["addon.gproj",first,...(replace ? [first+".old"] : [])].sort());
    expect(snap(outside)).toEqual(away);
    if (replace) {
      expect(readFileSync(path,"utf8")).toBe("foreign");
      expect(r.text).toContain(`file ${path}: replaced; size, hash and write time unavailable`);
    } else {
      expect(r.text).toContain(`file ${path}: created by this call, left in place; ${written!.length} bytes; SHA-256 ${createHash("sha256").update(written!).digest("hex")}; written ${stamp}`);
    }
  });
});

it("menu_create counts local presets but does not read a linked config directory outside the addon", async () => {
  const c = await session(profiled({lane:"W1"}));
  const local = addon(mkdtempSync(join(projects,"menu-local-")));
  const linked = addon(mkdtempSync(join(projects,"menu-linked-")));
  const configDir = join(local,"Configs","System");
  mkdirSync(configDir,{recursive:true});
  writeFileSync(join(configDir,"chimeraMenus.conf"),"MenuPreset A\nMenuPreset B\n");
  symlinkSync(join(local,"Configs"),join(linked,"Configs"),"junction");
  const good = await call(c,"menu_create",{...WRITES.menu_create,projectPath:local});
  expect(good).toMatchObject({isError:false,text:expect.stringContaining("(2 presets)")});
  const skipped = await call(c,"menu_create",{...WRITES.menu_create,projectPath:linked});
  expect(skipped.isError,skipped.text).toBe(false);
  expect(skipped.text).not.toContain("(2 presets)");
});

it("scenario_create_conflict reads a local parent chain but not a linked parent directory outside the addon", async () => {
  const c = await session(profiled({lane:"W1"}));
  const local = addon(mkdtempSync(join(projects,"scenario-local-")));
  const linked = addon(mkdtempSync(join(projects,"scenario-linked-")));
  const parents = join(local,"Parents");
  mkdirSync(parents);
  writeFileSync(join(parents,"Mid.ent"),'SubScene {\n Parent "{1111111111111111}Parents/Top.ent"\n}');
  writeFileSync(join(parents,"Top.ent"),"SCR_GameModeCampaign SCR_CampaignFactionManager SCR_AIWorld");
  symlinkSync(parents,join(linked,"Parents"),"junction");
  const args = {...WRITES.scenario_create_conflict,worldName:"{1111111111111111}Parents/Mid.ent"};
  const good = await call(c,"scenario_create_conflict",{...args,projectPath:local});
  expect(good).toMatchObject({isError:false,text:expect.stringContaining("parent world already has a game mode and a faction manager")});
  const skipped = await call(c,"scenario_create_conflict",{...args,projectPath:linked});
  expect(skipped).toMatchObject({isError:false,text:expect.stringContaining("Parent world not readable")});
});

describe("A4 the MCP handler folder", () => {
  const HANDLERS = "Scripts/WorkbenchGame/EnfusionMCP";
  function withHandlers(name: string, link?: string) {
    const dir = addon(join(projects, name));
    const handlers = join(dir, HANDLERS);
    mkdirSync(handlers, { recursive: true });
    writeFileSync(join(handlers, "EMCP_X.c"), "// original\n");
    writeFileSync(join(handlers, "EMCP_X.agr"), "original\n");
    if (link) {
      mkdirSync(join(dir, link, ".."), { recursive: true });
      symlinkSync(handlers, join(dir, link), "junction");
    }
    return { dir, handlers };
  }
  const REFUSED = /is in the MCP handler folder, which a profile session never writes/;

  it.each([HANDLERS, "scripts/workbenchgame/enfusionmcp", `${HANDLERS}::$INDEX_ALLOCATION`, `${HANDLERS}/Sub`])(
    "I5 animation_graph with outputPath %s writes nothing, neither author nor setup",
    async (outputPath) => {
      const { dir, handlers } = withHandlers(`Anim${outputPath.length}${outputPath === HANDLERS ? "" : "v"}`);
      const was = snap(handlers);
      const c = await session(profiled(), true);
      for (const args of [{ action: "author" }, { action: "setup", step: "agr" }]) {
        const r = await call(c, "animation_graph", { ...args, vehicleName: "EMCP_X", outputPath, projectPath: dir });
        expect(r.text).toMatch(REFUSED);
      }
      expect(snap(handlers)).toEqual(was);
    }
  );

  it.each<[string, string, Record<string, unknown>]>([
    ["script_create", "Scripts/Game", { className: "EMCP_X", scriptType: "basic" }],
    ["script_create", "Scripts/Game", { className: "EMCP_New", scriptType: "basic" }],
    ["menu_create", "scripts/Game/UI", { action: "create", className: "EMCP_Menu" }],
    ["gamemode_scaffold", "scripts/Game/GameMode", { action: "create", features: ["battle_prep"] }],
  ])("I5 %s through a junction %s into the handler folder writes nothing (%o)", async (name, link, args) => {
    const { dir, handlers } = withHandlers(`J_${name}_${String(args.className ?? "x")}`, link);
    const was = snap(handlers);
    const r = await call(await session(profiled(), true), name, { ...args, projectPath: dir });
    expect(r.text).toMatch(REFUSED);
    expect(snap(handlers)).toEqual(was);
  });

  it("refuses the folder by every spelling Windows opens, also behind a junction that leads out of it", () => {
    const { dir } = withHandlers("Spell");
    const config = profiled();
    for (const p of [`${HANDLERS}/EMCP_X.c`, `${HANDLERS}/New.c`, "SCRIPTS/workbenchGame/ENFUSIONMCP", "Scripts./WorkbenchGame /EnfusionMCP./a.c", `${HANDLERS}::$INDEX_ALLOCATION/a.c`]) {
      expect(() => assertWritable(config, dir, join(dir, p)), p).toThrow(REFUSED);
    }
    for (const p of ["Scripts/WorkbenchGame/EnfusionMCPx/a.c", "Scripts/WorkbenchGame/Other.c", `${HANDLERS}.meta`]) {
      expect(() => assertWritable(config, dir, join(dir, p)), p).not.toThrow();
    }
    const turned = addon(join(projects, "Turned"));
    mkdirSync(join(turned, "Other"));
    mkdirSync(join(turned, "Scripts", "WorkbenchGame"), { recursive: true });
    symlinkSync(join(turned, "Other"), join(turned, HANDLERS), "junction");
    expect(() => assertWritable(config, turned, join(turned, HANDLERS, "a.c"))).toThrow(REFUSED);
    expect(() => assertWritable(base(), turned, join(turned, HANDLERS, "a.c"))).not.toThrow();
  });

  it("without a profile the folder is written as before", async () => {
    const { dir, handlers } = withHandlers("Stdio");
    const r = await call(await session(base()), "animation_graph", { action: "author", vehicleName: "EMCP_New", outputPath: HANDLERS, projectPath: dir });
    expect(r.isError, r.text).toBe(false);
    expect(existsSync(join(handlers, "EMCP_New.agr"))).toBe(true);
    expect(existsSync(join(handlers, "EMCP_New.ast"))).toBe(true);
  });
});
