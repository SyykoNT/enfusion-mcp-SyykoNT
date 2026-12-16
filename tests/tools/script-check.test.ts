import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, renameSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";

vi.mock("../../src/utils/process.js", async (actual) => ({
  ...(await actual<typeof import("../../src/utils/process.js")>()),
  findPids: vi.fn(() => []),
  processInfo: vi.fn(() => undefined),
  launchProcessSnapshot: vi.fn(async () => []),
  workbenchCommandLines: vi.fn(() => [{ pid: 123, gproj: "C:\\Other\\addon.gproj" }]),
}));
const seam = vi.hoisted(() => ({ spawn: vi.fn(), sweep: vi.fn(), windows: vi.fn(), end: vi.fn() }));
vi.mock("node:child_process", async (actual) => ({ ...(await actual<typeof import("node:child_process")>()), spawn: seam.spawn }));
vi.mock("../../src/watchdog/wb-watch.js", async (actual) => ({
  ...(await actual<typeof import("../../src/watchdog/wb-watch.js")>()),
  sweepForStart: seam.sweep,
}));
vi.mock("../../src/watchdog/win-helper.js", async (actual) => {
  const mod = await actual<typeof import("../../src/watchdog/win-helper.js")>();
  return { ...mod, helper: { ...mod.helper, launchWindows: (...args: unknown[]) => seam.windows(...args) } };
});
vi.mock("../../src/utils/lane-process.js", async (actual) => ({
  ...(await actual<typeof import("../../src/utils/lane-process.js")>()),
  endExactProcess: (...args: unknown[]) => seam.end(...args),
}));

const { STOCK_WORKBENCH_EXE } = await import("../../src/utils/workbench-image.js");
const laneProcesses = await import("../../src/utils/lane-process.js");
const guards = await import("../../src/utils/lane-acting.js");
const { compileRun } = await import("../../src/workbench/cli.js");
const { ScriptIssues, ISSUE_CAP } = await import("../../src/workbench/reload-log.js");
const proc = await import("../../src/utils/process.js");
const { helper } = await import("../../src/watchdog/win-helper.js");
const { LEAK_TEXT } = await import("../../src/watchdog/signals.js");
const { WorkbenchClient, WorkbenchError } = await import("../../src/workbench/client.js");
const { encodePascalString } = await import("../../src/workbench/protocol.js");
const { registerScriptCheck } = await import("../../src/tools/script-check.js");
const { RELOAD_LOCKED } = await import("../../src/tools/wb-reload.js");
const { PROFILE_TOOLS } = await import("../../src/http/allowlist.js");
const { laneActingRefusal } = await import("../../src/utils/lane-acting.js");
const { realTrouble, CANT, FATAL, FOLDER, INTERLEAVED, OWNER_CREATED, PID, START1, TOOK, apiError, harness, listening } = await import("./reload-harness.js");
type Harness = ReturnType<typeof harness>;
type Reply = { content: { text: string }[]; isError?: boolean };
type Client = InstanceType<typeof WorkbenchClient>;

const STARTS = [
  "09:37:02.805  SCRIPT       : SCRIPT       : Reloading game scripts",
  "09:37:02.819   SCRIPT       : SCRIPT       : Script validation",
  "09:37:03.465 SCRIPT       : Reloading game scripts",
  "09:37:03.465  SCRIPT       : Script validation",
];
const W_VANILLA = "09:37:03.465   SCRIPT    (W): @\"Scripts/Game/Editor/Components/EditableEntity/SCR_EditableEntityComponent.c,787\": 'GetPlayerPlatformKind' is obsolete";
const E_OWN = "09:37:03.916   SCRIPT    (E): @\"Scripts/Game/MCPScriptCheck169/SC169_Probe.c,5\": Can't find variable 'm_iMissing169'";
const E_KNOCK1 = '09:37:03.960   SCRIPT    (E): @"Scripts/Game/UI/Menu/ContentBrowser/Common/SCR_ScenarioUICommon.c,452": Can\'t find class Tuple2';
const E_KNOCK2 = '09:37:03.961   SCRIPT    (E): @"Scripts/Game/UI/Menu/ContentBrowser/Common/SCR_ScenarioUICommon.c,517": Can\'t find class Tuple2';
const CANT_GAME = "09:37:03.969   SCRIPT    (E): Can't compile \"Game\" script module!";
const SUMMARY = ["", "Scripts/Game/MCPScriptCheck169/SC169_Probe.c(5): Can't find variable 'm_iMissing169'"];
const END = "09:37:04.085 PROFILING    : Reloading game scripts took: 1280.376400 ms";
const GAME_BROKEN = [...STARTS, W_VANILLA, E_OWN, E_KNOCK1, E_KNOCK2, CANT_GAME, ...SUMMARY, END];
const W_OWN = "09:37:30.866   SCRIPT    (W): @\"Scripts/Game/MCPScriptCheck169/SC169_Probe.c,5\": Variable 'unused169' is not used";
const E_WB = "09:37:31.029   SCRIPT    (E): @\"scripts/WorkbenchGame/MCPScriptCheck169/SC169_Wb.c,5\": Unknown type 'BadType169'";
const E_WB_VANILLA = '09:37:31.039   SCRIPT    (E): @"scripts/WorkbenchGame/ResourceManager/SCR_PrefabTemplateClassCheckPlugin.c,50": Error in parameters';
const WB_BROKEN = [...STARTS, W_OWN, E_WB, E_WB, E_WB_VANILLA, "09:37:31.054   SCRIPT    (E): Can't compile \"WorkbenchGame\" script module!", "09:37:31.101  PROFILING    : Compiling Game scripts took: 1093.041400 ms", END];
const WARNINGS_ONLY = [...STARTS, W_VANILLA, W_OWN, END];

const PROBE = "Scripts/Game/MCPScriptCheck169/SC169_Probe.c";
const WB_FILE = "scripts/WorkbenchGame/MCPScriptCheck169/SC169_Wb.c";
const NOT_ON_DISK = "### not found on disk (game data or a packed addon)";
const OWN = "MCPScriptCheck169";

const file = (path: string, text = "x") => (mkdirSync(dirname(path), { recursive: true }), writeFileSync(path, text));
function addon(root: string, folder: string, id: string, ...files: string[]) {
  const dir = join(root, folder);
  file(join(dir, "addon.gproj"), `GameProject {\n ID "${id}"\n GUID "1111111111111111"\n}\n`);
  for (const f of files) file(join(dir, f));
  return dir;
}

function world() {
  const root = mkdtempSync(join(tmpdir(), "emcp-sc-"));
  const projects = join(root, "projects");
  const deps = join(root, "deps");
  mkdirSync(deps);
  const own = addon(projects, OWN, OWN, PROBE, WB_FILE);
  const config = { projectPath: projects, defaultMod: OWN, gamePath: join(root, "game"), workbenchPath: join(root, "tools"), addonsDir: projects } as Config;
  return { root, projects, deps, own, gproj: join(own, "addon.gproj"), config };
}

function register(client: Client, config: Config) {
  let run!: (a: Record<string, unknown>) => Promise<Reply>;
  let description = "";
  registerScriptCheck(
    { registerTool: (_n: string, d: { description: string }, h: typeof run) => ((run = h), (description = d.description)) } as unknown as McpServer,
    config,
    client
  );
  return { check: async (a: Record<string, unknown> = {}) => run(a), description };
}

function live(opts: Parameters<typeof harness>[0] = {}, w = world(), roots: string[] = [w.deps]) {
  const h = harness(opts);
  const snapshot = { pid: PID, created: OWNER_CREATED, gproj: w.gproj, addonsDir: roots.join(","), owned: true };
  h.client.portOwnerInfo = async () => snapshot;
  const other = [vi.spyOn(h.client, "call"), vi.spyOn(h.client, "callBound")];
  return { h, w, other, ...register(h.client, w.config) };
}
const failWith = (h: Harness, lines: string[]) => h.at(1_000, () => (h.append(lines), h.fail(apiError("Workbench error: Compilation failed"))));
const okWith = (h: Harness, lines: string[]) => h.at(1_000, () => (h.append(lines), h.ok()));
const text = (r: Reply) => r.content[0].text;
const first = (r: Reply) => text(r).split("\n")[0];
const group = (t: string, heading: string) => t.split("\n\n").find((b) => b.startsWith(heading));

const nothingSent = (h: Harness) => {
  expect(h.count("marker")).toBe(0);
  expect(h.count("ReloadScripts")).toBe(0);
  expect(seam.spawn).not.toHaveBeenCalled();
};
const pressed: string[] = [];

beforeEach(() => {
  seam.spawn.mockReset();
  seam.sweep.mockReset();
  seam.windows.mockReset().mockImplementation(() => { pressed.push("launchWindows"); throw new Error("no helper call"); });
  seam.end.mockReset().mockImplementation(() => { throw new Error("no end request"); });
  vi.mocked(proc.processInfo).mockReset().mockReturnValue(undefined);
  vi.mocked(proc.launchProcessSnapshot).mockReset().mockResolvedValue([]);
  vi.stubEnv("ENFUSION_WORKBENCH_PROFILE", "");
  pressed.length = 0;
  for (const k of Object.keys(helper) as (keyof typeof helper)[]) {
    if (typeof helper[k] === "function") vi.spyOn(helper, k as never).mockImplementation((() => (pressed.push(k), Promise.reject(new Error("no helper call")))) as never);
  }
});
afterEach(() => {
  expect(pressed).toEqual([]);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("live outcome and the counted run's issues", () => {
  it("keeps only listed tuples in seen when the issue cap is reached", () => {
    const issues = new ScriptIssues();
    const issue = (kind: string, n: number) => `09:00:00.000 SCRIPT (${kind}): @"Scripts/Game/A.c,${n}": message`;
    for (let n = 1; n <= ISSUE_CAP * 10; n++) issues.add(issue("E", n));
    issues.add(issue("W", ISSUE_CAP + 1));
    expect(issues.capped.errors).toBe(true);
    expect(issues.warnings.map((w) => w.line)).toEqual([ISSUE_CAP + 1]);
    expect(issues["seen"].size).toBe(ISSUE_CAP + 1);
  });
  it("I1 own Game script broken: compile failed, own error first, vanilla knock-ons not found on disk", async () => {
    const t = live();
    failWith(t.h, GAME_BROKEN);
    const r = await t.check();
    expect(first(r)).toBe("compile failed");
    expect(r.isError).toBe(true);
    expect(text(r)).toContain(`Errors: 3, warnings: 1.`);
    expect(group(text(r), `### ${OWN} (this addon)`)).toBe(`### ${OWN} (this addon): errors 1, warnings 0\n- error \`${PROBE}:5\` Can't find variable 'm_iMissing169'`);
    expect(text(r).indexOf(`### ${OWN}`)).toBeLessThan(text(r).indexOf(NOT_ON_DISK));
    expect(group(text(r), NOT_ON_DISK)).toContain("SCR_ScenarioUICommon.c:452` Can't find class Tuple2");
    expect(text(r)).not.toContain("no errors in");
    expect(t.h.sent).toEqual(["EMCP_WB_GetState", "marker", "ReloadScripts"]);
    for (const s of t.other) expect(s).not.toHaveBeenCalled();
  });

  it("I1 works with no world open", async () => {
    const t = live();
    t.h.state.mode = "no_world_editor";
    failWith(t.h, GAME_BROKEN);
    expect(first(await t.check({ mode: "live" }))).toBe("compile failed");
  });

  it("I2 only WorkbenchGame broken and ReloadScripts answers Ok: compile failed, each error once, never compiled", async () => {
    const t = live();
    okWith(t.h, WB_BROKEN);
    const r = await t.check();
    expect(first(r)).toBe("compile failed");
    expect(text(r)).toContain("Errors: 2, warnings: 1.");
    expect(group(text(r), `### ${OWN}`)).toBe(`### ${OWN} (this addon): errors 1, warnings 1\n- error \`${WB_FILE}:5\` Unknown type 'BadType169'\n- warning \`Scripts/Game/MCPScriptCheck169/SC169_Probe.c:5\` Variable 'unused169' is not used`);
  });

  it("I3 scripts compile with an own warning: not clean, warnings counted per group, own ones listed, others only for a matching path", async () => {
    for (const [path, listed] of [[undefined, 1], ["scripts\\game\\mcpscriptcheck169", 1], ["Scripts/Game/", 2], ["Prefabs/", 1]] as const) {
      const t = live();
      okWith(t.h, WARNINGS_ONLY);
      const r = await t.check({ path });
      expect(first(r), path).toBe("not clean");
      expect(r.isError).toBeUndefined();
      expect(text(r)).toContain("Errors: 0, warnings: 2.");
      expect(text(r)).toContain(`### ${OWN} (this addon): errors 0, warnings 1`);
      expect(text(r)).toContain(`${NOT_ON_DISK}: errors 0, warnings 1`);
      expect(text(r).split("\n").filter((l) => l.startsWith("- warning")), path).toHaveLength(listed);
    }
  });

  it("I21 only the counted run: not the lines before the marker, before its start, or after its end", async () => {
    const err = (name: string) => `09:00:00.000   SCRIPT    (E): @"Scripts/Game/${name}.c,1": ${name}`;
    const t = live({ before: [START1, err("older"), CANT, TOOK] });
    okWith(t.h, [err("beforeStart"), ...STARTS, err("counted"), err("counted"), CANT_GAME, err("afterFail"), END, ...STARTS, err("secondRun"), END]);
    const r = await t.check();
    expect(first(r)).toBe("compile failed");
    expect(text(r)).toContain("Errors: 1, warnings: 0.");
    expect(text(r)).toContain("`Scripts/Game/counted.c:1` counted");
    expect(text(r)).not.toMatch(/older|beforeStart|afterFail|secondRun/);
  });

  it("I21 a finished run keeps nothing logged after its took line", async () => {
    const t = live();
    okWith(t.h, [...WARNINGS_ONLY, E_OWN]);
    const r = await t.check();
    expect(first(r)).toBe("not clean");
    expect(text(r)).toContain("Errors: 0, warnings: 2.");
  });

  it("I21 more than 500 errors and warnings: 500 kept of each and the reply says so", async () => {
    const t = live();
    const many = (level: string) => Array.from({ length: 501 }, (_, i) => `09:00:00.000   SCRIPT    (${level}): @"Scripts/Game/A.c,${i}": m${level}`);
    okWith(t.h, [...STARTS, ...many("E"), ...many("W"), CANT_GAME, END]);
    const out = text(await t.check());
    expect(out).toContain("Errors: 500, warnings: 500.");
    expect(out).toContain("Only the first 500 errors are kept; the log holds more.");
    expect(out).toContain("Only the first 500 warnings are kept; the log holds more.");
    expect(out).not.toContain("Scripts/Game/A.c:500`");
  });

  const as = (level: string) => `09:00:00.000   SCRIPT    (${level}): @"Scripts/Game/Both.c,2": same`;
  it.each([["warning then error", "W", "E"], ["error then warning", "E", "W"]])("I26 one tuple as %s: one entry, as an error", async (_n, a, b) => {
    const t = live();
    okWith(t.h, [...STARTS, as(a), as(b), as(a), CANT_GAME, END]);
    const out = text(await t.check({ path: "Scripts/" }));
    expect(out).toContain("Errors: 1, warnings: 0.");
    expect(out.split("\n").filter((l) => l.includes("Both.c:2"))).toEqual(["- error `Scripts/Game/Both.c:2` same"]);
  });

  it("a warning whose error comes after 500 others is an error", async () => {
    const t = live();
    const errors = Array.from({ length: 500 }, (_, i) => `09:00:00.000   SCRIPT    (E): @"Scripts/Game/A.c,${i}": m`);
    okWith(t.h, [...STARTS, as("W"), ...errors, as("E"), as("W"), CANT_GAME, END]);
    const out = text(await t.check({ path: "Scripts/Game/Both.c" }));
    expect(out).toContain("Errors: 500, warnings: 0.");
    expect(out).toContain("Only the first 500 errors are kept; the log holds more.");
    expect(out.split("\n").filter((l) => l.includes("Both.c:2"))).toEqual(["- error `Scripts/Game/Both.c:2` same"]);
  });

  it("I32 errors past the cap, none of the kept ones own: no errors in the own addon is said of the first 500 only", async () => {
    const t = live();
    const errors = Array.from({ length: 501 }, (_, i) => `09:00:00.000   SCRIPT    (E): @"Scripts/Game/Dep/D.c,${i}": m`);
    failWith(t.h, [...STARTS, ...errors, CANT_GAME, END]);
    const out = text(await t.check());
    expect(out.split("\n")).toContain(`no errors in ${OWN} among the first 500 errors`);
    expect(out).toContain("Only the first 500 errors are kept; the log holds more.");
    const own = live();
    failWith(own.h, [...STARTS, ...errors, E_OWN, CANT_GAME, END]);
    expect(text(await own.check())).toContain(`- error \`${PROBE}:5\``);
  });

  it("I15 a log shared with a Workbench started in the same second: not confirmed, no issue list", async () => {
    const t = live();
    t.h.state.processes = async () => [{ pid: PID, created: OWNER_CREATED }, { pid: 77, created: OWNER_CREATED + 700 }];
    failWith(t.h, GAME_BROKEN);
    const r = await t.check();
    expect(first(r)).toBe("not confirmed: the log may be shared with Workbench PID 77 (started in the same second or the second before)");
    expect(text(r)).not.toContain("SC169_Probe");
  });

  const answer = (h: Harness, lines: string[], reply: () => void) => h.at(1_000, () => (h.append(lines), reply()));
  const ROWS: [string, Parameters<typeof harness>[0], (h: Harness) => void, string, string?][] = [
    ["2", { marker: "payload" }, () => {}, "Reload not sent: Workbench answered the request marker as if it were a real call"],
    ["2a", { marker: "lost" }, (h) => (h.state.onMarker = () => h.append([FATAL])), `Workbench crashed: "${FATAL}". ReloadScripts was not sent.`, "Log folder: "],
    ["3", {}, (h) => answer(h, [START1, FATAL], () => {}), `Workbench crashed: "${FATAL}"`, "Log folder: "],
    ["4", {}, (h) => answer(h, [], () => (h.state.probe = "absent")), `Workbench exited during the reload (PID ${PID})`, "Log folder: "],
    ["5", {}, (h) => answer(h, WARNINGS_ONLY, () => ((h.state.listeners = listening(99)), h.ok())), "the Workbench on the port changed"],
    ["6", {}, (h) => answer(h, [START1, INTERLEAVED, TOOK], () => h.ok()), "damaged evidence line after the request marker"],
    ["7", {}, (h) => answer(h, WARNINGS_ONLY, () => h.fail(apiError("Workbench error: No such function"))), 'Workbench answered "Workbench error: No such function"'],
    ["10", {}, (h) => answer(h, [START1], () => h.ok()), "Reload started after this request: not finished after 300 s"],
    ["10a", {}, () => {}, "ReloadScripts answer still pending after 300 s"],
    ["11", {}, (h) => answer(h, [], () => h.ok()), "no reload-start line after this request within 300 s", "TROUBLE"],
  ];
  it.each(ROWS)("I22 row %s is not confirmed with its heading and body, never compiled", async (row, opts, set, heading, body) => {
    const t = live(opts);
    if (row === "11") t.h.client.troubleNote = async () => "TROUBLE";
    set(t.h);
    const r = await t.check();
    expect(first(r)).toBe(`not confirmed: ${heading}`);
    expect(r.isError).toBe(true);
    expect(text(r)).not.toMatch(/^compiled/);
    if (body) expect(text(r)).toContain(body);
    expect(text(r)).not.toContain("###");
  });
});

describe("attribution", () => {
  const dep = "Scripts/Game/Dep/D.c";
  const E_DEP = `09:37:03.916   SCRIPT    (E): @"${dep},3": x`;
  const run = [...STARTS, E_DEP, CANT_GAME, END];

  it("I4 an error only in a dependency under -addonsDir is listed under its ID, with no errors in the own addon", async () => {
    const w = world();
    addon(w.deps, "dep-folder", "DepID", dep);
    const t = live({}, w);
    failWith(t.h, run);
    const out = text(await t.check());
    expect(out).toContain(`no errors in ${OWN}`);
    expect(group(out, "### DepID")).toBe(`### DepID: errors 1, warnings 0\n- error \`${dep}:3\` x`);
    expect(out).not.toContain("(this addon)");
  });

  it("a target other than the running project is refused, the running one is checked", async () => {
    const w = world();
    const other = addon(w.projects, "OtherAddon", "OtherID");
    const t = live({}, w);
    for (const args of [{ gprojPath: join(other, "addon.gproj") }, { addonName: "OtherAddon" }, { addonName: "No-Such-Addon" }]) {
      const r = await t.check(args);
      expect(first(r)).toMatch(/^not confirmed: Workbench PID \d+ on port 5775 runs .*, not .*nothing was checked/);
    }
    nothingSent(t.h);
    expect(t.h.count("ValidateScripts")).toBe(0);
    okWith(t.h, WARNINGS_ONLY);
    expect(first(await t.check({ gprojPath: w.gproj }))).toBe("not clean");
  });

  it("I4 the own addon under an -addonsDir root is not counted twice", async () => {
    const w = world();
    const t = live({}, w, [w.projects]);
    failWith(t.h, GAME_BROKEN);
    const out = text(await t.check());
    expect(out).toContain(`### ${OWN} (this addon): errors 1`);
    expect(out).not.toContain("ambiguous");
  });

  it("an error in a dependency whose project file is named after it is listed under its ID", async () => {
    const w = world();
    const dir = addon(w.deps, "Dep", "DepID", dep);
    renameSync(join(dir, "addon.gproj"), join(dir, "Dep.gproj"));
    const t = live({}, w);
    failWith(t.h, run);
    const out = text(await t.check());
    expect(out).toContain("### DepID: errors 1");
    expect(out).not.toContain("not found on disk");
  });

  it("I5 the same path in two addons is ambiguous, and an unreadable or relative root is unknown, never not found", async () => {
    const w = world();
    addon(w.deps, "a", "AID", dep);
    addon(w.deps, "b", "BID", dep);
    let t = live({}, w);
    failWith(t.h, run);
    expect(text(await t.check())).toContain("### ambiguous: AID, BID: errors 1");

    for (const bad of [join(w.root, "missing"), "./addons"]) {
      t = live({}, world(), [bad]);
      failWith(t.h, run);
      const out = text(await t.check());
      expect(out).toContain(`### unknown (${bad} unreadable): errors 1`);
      expect(out).not.toContain("not found on disk");
    }
    const one = world();
    addon(one.deps, "a", "AID", dep);
    t = live({}, one, [one.deps, join(one.root, "missing")]);
    failWith(t.h, run);
    expect(text(await t.check())).toContain(`### unknown (${join(one.root, "missing")} unreadable)`);
  });

  it("I27 an owner without -addonsDir: said so, other addons are unknown, never not found", async () => {
    const t = live({}, world(), []);
    failWith(t.h, GAME_BROKEN);
    const out = text(await t.check());
    expect(out).toContain("no -addonsDir on the Workbench command line: other addons not looked up");
    expect(out).toContain(`### ${OWN} (this addon): errors 1`);
    expect(out).toContain("### unknown (no addon roots): errors 2");
    expect(out).not.toContain("not found on disk");
  });

  it.each([["a relative", "addon.gproj"], ["a missing", undefined]])("I27 an owner with %s -gproj: own addon unknown, no 'no errors in', never not found", async (_n, gproj) => {
    for (const roots of [true, false]) {
      const t = live();
      const addonsDir = roots ? t.w.deps : undefined;
      t.h.client.portOwnerInfo = async () => ({ pid: PID, created: OWNER_CREATED, gproj, addonsDir, owned: true });
      failWith(t.h, GAME_BROKEN);
      const out = text(await t.check());
      expect(out).toContain("own addon unknown (no absolute -gproj)");
      expect(out).toContain(roots ? "### unknown (own addon unknown): errors 3" : "### unknown (no addon roots): errors 3");
      expect(out).not.toMatch(/no errors in|\(this addon\)|not found on disk/);
    }
  });

  it.each([
    "../outside.c",
    "Scripts/..\\..\\outside.c",
    ...(process.platform === "win32" ? ["C:\\outside.c", "\\\\server\\share\\outside.c"] : []),
    "/outside.c",
    "Scripts/.. /outside.c",
  ])("I21 the path %s is never joined: unknown (path not checked)", async (path) => {
    const w = world();
    file(join(w.projects, "outside.c"));
    file(join(w.root, "outside.c"));
    file(join(w.own, "outside.c"));
    addon(w.deps, "d", "DepID", "outside.c");
    const t = live({}, w);
    failWith(t.h, [...STARTS, `09:00:00.000   SCRIPT    (E): @"${path},1": m`, CANT_GAME, END]);
    const out = text(await t.check());
    expect(out).toContain("### unknown (path not checked): errors 1");
    expect(out).not.toContain("(this addon)");
    expect(out).not.toContain("### DepID");
  });
});

describe("refusals before anything is sent or started", () => {
  const gate = (setup: (t: ReturnType<typeof live>) => void) => {
    const t = live();
    setup(t);
    return t;
  };

  it("I6 Play: refused, no marker, no reload", async () => {
    const t = gate((x) => (x.h.state.mode = "game"));
    const r = await t.check();
    expect(first(r)).toBe("not confirmed: Workbench is in play mode (read just now). Call wb_stop first, or wait for the play test to end.");
    expect(r.isError).toBe(true);
    nothingSent(t.h);
  });

  const realOwner = (listeners: string) => {
    const h = harness();
    h.state.listeners = listeners;
    const w = world();
    return { h, w, ...register(h.client, w.config) };
  };

  it.each([
    ["a foreign Workbench", listening(PID), /^not confirmed: Workbench PID 4242 on port 5775 is not owned: no launch record/],
    ["several listeners", listening(1, 2), /^not confirmed: several processes listen on port 5775$/],
    ["an unread owner", "", /^not confirmed: who listens on port 5775 could not be read$/],
  ])("I7 %s: refused with a reason in auto and live, no headless run", async (_n, listeners, reason) => {
    for (const mode of ["auto", "live"]) {
      const t = realOwner(listeners);
      const r = await t.check({ mode });
      expect(first(r)).toMatch(reason);
      expect(r.isError).toBe(true);
      expect(t.h.sent).toEqual([]);
      nothingSent(t.h);
    }
  });

  it.each([
    ["a non-local host", (c: Client) => Object.assign(c, { host: "192.168.1.2" })],
    ["a non-Windows PC", (c: Client) => (c.ownerProbe.platform = "linux")],
    ["a failed listener read", (c: Client) => (c.ownerProbe.listeners = async () => "")],
  ])("I10 auto on %s: not confirmed, nothing sent or started", async (_n, set) => {
    const t = realOwner(listening());
    set(t.h.client);
    const r = await t.check();
    expect(first(r)).toMatch(/^not confirmed: who listens on port 5775 (could not be read|was not checked)/);
    expect(t.h.sent).toEqual([]);
    nothingSent(t.h);
  });

  it("I11 live with nothing listening: the headless hint, nothing started", async () => {
    const t = realOwner(listening());
    const r = await t.check({ mode: "live" });
    expect(text(r)).toBe('not confirmed: nothing listens on port 5775; mode: "headless" checks the files on disk');
    nothingSent(t.h);
  });

  it("I16 a reload already waiting: RELOAD_LOCKED, nothing sent or read", async () => {
    const t = live();
    const spy = vi.spyOn(t.h.client, "portOwnerInfo");
    t.h.client.lockReload();
    const r = await t.check();
    expect(text(r)).toBe(RELOAD_LOCKED);
    expect(r.isError).toBe(true);
    expect(spy).not.toHaveBeenCalled();
    expect(t.h.sent).toEqual([]);
    nothingSent(t.h);
  });

  it("I16 the lock is free after a refusal and after a thrown error", async () => {
    const t = live();
    t.h.state.mode = "game";
    await t.check();
    const release = t.h.client.lockReload();
    expect(release).toBeTypeOf("function");
    release!();
    t.h.client.portOwnerInfo = async () => {
      throw new Error("boom");
    };
    expect(first(await t.check())).toBe("not confirmed: boom");
    expect(t.h.client.lockReload()).toBeTypeOf("function");
  });

  it("I16 a script_check holds the lock against wb_reload while it waits", async () => {
    const t = live();
    failWith(t.h, GAME_BROKEN);
    const running = t.check();
    const second = await t.h.reload();
    expect(second.content[0].text).toContain(RELOAD_LOCKED);
    await running;
    expect(t.h.count("ReloadScripts")).toBe(1);
  });

  it.each([
    ["no_handlers", 'not confirmed: could not read the Workbench mode (MCP handlers not loaded); mode: "headless" checks the files on disk'],
    ["stale", "not confirmed: Refused: a refused open left the world"],
    ["unknown", "not confirmed: could not read the Workbench mode; run wb_diagnose"],
    ["not_running", "not confirmed: Workbench is not running on 127.0.0.1:5775"],
  ] as const)("I18 mode %s refuses with its reason", async (mode, reason) => {
    const t = live();
    t.h.client.probeMode = async () => mode;
    const r = await t.check();
    expect(first(r).startsWith(reason)).toBe(true);
    expect(r.isError).toBe(true);
    nothingSent(t.h);
  });

  it.each(["W0", "W10"].flatMap((lane) => ["auto", "live", "headless"].map((mode) => [lane, mode])))("invalid lane %s mode %s: refused before any read, send or start", async (lane, mode) => {
    const w = world();
    const h = harness();
    const owner = vi.spyOn(h.client, "portOwnerInfo");
    const lock = vi.spyOn(h.client, "lockReload");
    const probe = vi.spyOn(h.client, "probeMode");
    const r = await register(h.client, { ...w.config, lane }).check({ mode });
    expect(text(r)).toBe(laneActingRefusal({ lane }));
    expect(r.isError).toBe(true);
    for (const s of [owner, lock, probe]) expect(s).not.toHaveBeenCalled();
    expect(h.sent).toEqual([]);
    nothingSent(h);
    expect(proc.findPids).not.toHaveBeenCalled();
  });
});

describe("I8 and I25: a listener replaced after the owner snapshot gets zero bytes", () => {
  const OWNER_PID = 111;
  const OTHER_PID = 999;
  const OK_STATE = Buffer.concat([encodePascalString("Ok"), encodePascalString('{"status":"ok","mode":"edit"}')]);

  it.each([
    ["ValidateScripts", undefined, "ValidateScripts"],
    ["the marker", "EMCP_WB_GetState", "marker"],
    ["ReloadScripts", "EMCP_Mark_", "ReloadScripts"],
  ])("replaced before %s", async (_n, after, refused) => {
    const w = world();
    const pidOf = new Map<number, number>();
    const got: Record<number, string> = { [OWNER_PID]: "", [OTHER_PID]: "" };
    const servers: Server[] = [];
    let port = 0;
    const listen = async (pid: number) => {
      const server = createServer({ allowHalfOpen: true }, (socket) => {
        pidOf.set(socket.remotePort!, pid);
        let request = "";
        socket.on("error", () => {});
        socket.on("data", (d) => ((request += d.toString("latin1")), (got[pid] += d.toString("latin1"))));
        socket.on("end", async () => {
          if (pid !== OWNER_PID || !request) return void socket.end();
          if (after && request.includes(after)) {
            server.close();
            await listen(OTHER_PID);
          }
          socket.end(request.includes("EMCP_WB_GetState") ? OK_STATE : encodePascalString("Undefined API func"));
        });
      });
      await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
      port = (server.address() as { port: number }).port;
      servers.push(server);
    };
    await listen(OWNER_PID);

    const config = { ...w.config, lane: "W1" };
    const client = new WorkbenchClient("127.0.0.1", port, config);
    client.watcherAnswers = () => true;
    const strict = vi.spyOn(client, "closeSocket");
    const held = vi.spyOn(client, "holdRun");
    const logs = mkdtempSync(join(tmpdir(), "emcp-sc-logs-"));
    client.ownerProbe = {
      platform: "win32",
      listeners: async () => "",
      proc: async (pid) => ({ pid, ppid: 1, cmd: "x.exe", created: 5 }),
      connection: async (c) => {
        await vi.waitFor(() => expect(pidOf.has(c.peerPort)).toBe(true));
        return JSON.stringify([{ LocalAddress: c.address, LocalPort: c.port, RemoteAddress: c.peerAddress, RemotePort: c.peerPort, OwningProcess: pidOf.get(c.peerPort) }]);
      },
    };
    client.reloadProbe = { ...client.reloadProbe, logsRoot: () => logs, processes: async () => [], sleep: async () => {}, now: () => performance.now() * 100 };
    client.portOwnerInfo = async () => {
      if (!after) {
        servers[0].close();
        await listen(OTHER_PID);
      }
      return { pid: OWNER_PID, created: 5, gproj: w.gproj, owned: true };
    };
    try {
      const r = await register(client, config).check();
      expect(servers).toHaveLength(2);
      await new Promise((done) => setTimeout(done, 100));
      expect(got[OTHER_PID]).toBe("");
      expect(first(r)).toBe(`not confirmed: the Workbench on the port changed before ${refused} was sent; nothing was sent to it`);
      expect(r.isError).toBe(true);
      expect(got[OWNER_PID].includes("EMCP_WB_GetState")).toBe(refused !== "ValidateScripts");
      expect(got[OWNER_PID].includes("EMCP_Mark_")).toBe(refused === "ReloadScripts");
      expect(got[OWNER_PID]).not.toContain("ReloadScripts");
      expect(strict).not.toHaveBeenCalled();
      expect(held).not.toHaveBeenCalled();
    } finally {
      for (const s of servers) s.close();
    }
  });
});

describe("the bound mode probe", () => {
  it("a connection check slower than the 3 s answer time does not read as a dialog", async () => {
    const server = createServer({ allowHalfOpen: true }, (socket) => {
      socket.resume();
      socket.on("end", () => socket.end(Buffer.concat([encodePascalString("Ok"), encodePascalString('{"status":"ok","mode":"edit"}')])));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as { port: number };
    const client = new WorkbenchClient("127.0.0.1", port);
    const connection = async (c: { address: string; port: number; peerAddress: string; peerPort: number }) => {
      await new Promise((done) => setTimeout(done, 3_300));
      return JSON.stringify([{ LocalAddress: c.address, LocalPort: c.port, RemoteAddress: c.peerAddress, RemotePort: c.peerPort, OwningProcess: 111 }]);
    };
    try {
      const to = { pid: 111, created: 5, refuse: () => undefined, deps: { connection, proc: async (pid: number) => ({ pid, ppid: 1, cmd: "x.exe", created: 5 }) } };
      expect(await client.probeMode(to)).toBe("edit");
    } finally {
      server.close();
    }
  }, 15_000);
});

describe("I17 a dialog: the client's report stays in the reply, nothing is pressed", () => {
  const REPORT = 'Dialog open in PID 4242: "Reload world"';

  it.each([["ValidateScripts", 0], ["the mode probe", 1]])("before the call (%s timeout)", async (what, skip) => {
    const t = live();
    t.h.client.troubleNote = async () => REPORT;
    const impl = vi.mocked(t.h.client.rawCall).getMockImplementation()!;
    if (skip) vi.mocked(t.h.client.rawCall).mockImplementationOnce(impl);
    vi.mocked(t.h.client.rawCall).mockRejectedValueOnce(new WorkbenchError("timed out", "TIMEOUT"));
    const r = await t.check();
    expect(first(r)).toMatch(new RegExp(`^not confirmed: Workbench did not answer ${what} in time`));
    expect(text(r)).toContain(REPORT);
    nothingSent(t.h);
    for (const s of t.other) expect(s).not.toHaveBeenCalled();
  });

  it.each([
    ["row 11", (h: Harness) => h.at(1_000, () => h.ok())],
    ["row 10a", () => {}],
    ["row 10", (h: Harness) => h.at(1_000, () => (h.append([START1]), h.ok()))],
  ])("opened by the reload (%s)", async (_n, set) => {
    const t = live();
    t.h.client.troubleNote = async () => REPORT;
    set(t.h);
    const r = await t.check();
    expect(first(r)).toMatch(/^not confirmed: /);
    expect(text(r).split(REPORT)).toHaveLength(2);
    expect(t.h.sent).toEqual(["EMCP_WB_GetState", "marker", "ReloadScripts"]);
    for (const s of t.other) expect(s).not.toHaveBeenCalled();
  });
});

describe("the real timeout report reaches script_check", () => {
  it("probes only the Workbench on the port", async () => {
    const t = live();
    const probed = realTrouble(t.h.client);
    vi.mocked(t.h.client.rawCall).mockRejectedValueOnce(new WorkbenchError("timed out", "TIMEOUT"));
    expect(text(await t.check())).toContain("OWN-DIALOG");
    expect(probed).toEqual([PID]);
  });
});
describe("headless route", () => {
  const two = (n: number) => String(n).padStart(2, "0");
  const folderOf = (t: number) => {
    const d = new Date(t);
    return `logs_${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}_${two(d.getHours())}-${two(d.getMinutes())}-${two(d.getSeconds())}`;
  };
  const STARTED = new Date(2026, 10, 30, 9, 35, 50, 400).getTime();
  const record = (message: string) => `09:35:51.076   ENGINE       : ${message}`;
  const cliParams = (args: string[]) => record(`CLI Params: ${args.join(" ")} `);
  const MODULES = [
    "09:35:55.636    SCRIPT       : Module: WorkbenchGame; loaded 170x files",
    "09:35:55.642    SCRIPT       : Module: Game; loaded 5729x files",
    "09:35:55.679   PROFILING    : Compiling Game scripts took: 1410.442400 ms",
  ];
  const exits = (code: number) => {
    const child = new EventEmitter();
    setImmediate(() => child.emit("close", code, null));
    return child;
  };

  function headless(listeners = listening(), over: Partial<Config> = {}) {
    const w = world();
    const config = { ...w.config, ...over };
    const logs = join(w.root, "logs");
    mkdirSync(logs);
    const exe = join(config.workbenchPath, "Workbench", STOCK_WORKBENCH_EXE);
    file(exe);
    const h = harness();
    h.state.listeners = listeners;
    h.client.reloadProbe.processes = async () => [];
    const args = ["-gproj", w.gproj, "-wbSilent", "-noThrow", "-addonsDir", w.projects];
    const logFolder = (at: number, lines: string[]) => {
      const dir = join(logs, folderOf(at));
      file(join(dir, "console.log"), lines.join("\r\n"));
      return dir;
    };
    const runs = (lines: string[], opts: { exitCode?: number; head?: (spawned: string[]) => string[] } = {}) =>
      seam.spawn.mockImplementation((_exe: string, spawned: string[]) => {
        logFolder(STARTED, [...(opts.head ?? ((a) => [cliParams(a)]))(spawned), ...lines]);
        return exits(opts.exitCode ?? 0);
      });
    return { h, w, config, logs, exe, args, logFolder, runs, ...register(h.client, config) };
  }

  function headlessLane() {
    const t = headless(listening(), { lane: "W2" });
    const laneExe = join(t.w.root, "ExampleWorkbench.exe");
    file(laneExe);
    t.config.workbenchLaneExe = laneExe;
    t.config.workbenchLaneExes = [laneExe];
    const write = vi.spyOn(guards, "liveWriteRefusal").mockReturnValue(undefined);
    const processes = vi.spyOn(t.h.client.reloadProbe, "processes").mockResolvedValue([]);
    const identify = vi.spyOn(t.h.client, "ownExe").mockImplementation(() => process.platform === "win32"
      ? laneProcesses.launchExe(t.config)
      : { exe: laneExe, id: "lane-file" });
    const pin = vi.spyOn(t.h.client, "takePin");
    return { ...t, laneExe, write, processes, identify, pin };
  }

  it.each(["unread", "several"] as const)("an %s lane port takes no pin and starts nothing", async (unknown) => {
    const t = headlessLane();
    vi.spyOn(t.h.client, "portOwnerInfo").mockResolvedValue({ unknown });
    const why = unknown === "unread" ? "who listens on port 5775 could not be read" : "several processes listen on port 5775";
    expect(first(await t.check())).toBe(`not confirmed: ${why}`);
    expect(t.pin).not.toHaveBeenCalled();
    expect(seam.spawn).not.toHaveBeenCalled();
    expect(t.h.sent).toEqual([]);
  });

  it.each(["auto", "headless"])("an empty lane uses its own exe and game folder with no pin or sweep in %s", async (mode) => {
    const t = headlessLane();
    mkdirSync(t.config.gamePath);
    t.runs([E_OWN, CANT_GAME]);
    const r = await t.check({ mode });
    expect(first(r), text(r)).toBe("compile failed");
    expect(text(r)).toContain(`\`${PROBE}:5\` Can't find variable 'm_iMissing169'`);
    expect(seam.spawn.mock.calls[0][0]).toBe(t.laneExe);
    expect(seam.spawn.mock.calls[0][2].cwd).toBe(t.config.gamePath);
    expect(t.identify).toHaveBeenCalledTimes(2);
    expect(t.pin).not.toHaveBeenCalled();
    expect(seam.sweep).not.toHaveBeenCalled();
    expect(t.write).toHaveBeenCalledWith(t.config, dirname(t.w.gproj));
    expect(t.write.mock.invocationCallOrder[0]).toBeLessThan(t.processes.mock.invocationCallOrder[0]);
  });

  it.each(["loaded addon", "open", "gone", "read failed", "no exe", "retarget", "missing game"])("lane headless refuses before spawning: %s", async (why) => {
    const t = headlessLane();
    mkdirSync(t.config.gamePath);
    let expected: string;
    if (why === "loaded addon") {
      t.write.mockReturnValue("addon loaded");
      expected = "addon loaded";
    } else if (why === "open" || why === "gone") {
      t.processes.mockResolvedValue([{ pid: 123, created: 1 }]);
      if (why === "open") vi.mocked(proc.findPids).mockReturnValueOnce([123]);
      vi.stubEnv("ENFUSION_WORKBENCH_LOCK", undefined);
      expected = why === "open" ? "Workbench is open: PID 123 (C:\\Other\\addon.gproj). A second headless Workbench on the same addon can crash the open one. If its wb_launch ownership record matches, close it with wb_close; otherwise ask the user. mod compile with force: true runs anyway." : "Workbench is open: PID 123; nothing was started";
    } else if (why === "read failed") {
      t.processes.mockRejectedValue(new Error("read"));
      expected = "the running Workbenches could not be read; nothing was started";
    } else if (why === "no exe") {
      t.identify.mockReturnValue({ why: "missing" });
      expected = "this lane's Workbench exe could not be told (missing); nothing was started";
    } else if (why === "retarget") {
      t.identify.mockReturnValueOnce({ exe: t.laneExe, id: "old" }).mockReturnValue({ exe: t.laneExe, id: "new" });
      expected = "this lane's Workbench exe changed before the start; nothing was started";
    } else {
      rmSync(t.config.gamePath, { recursive: true });
      expected = `the game folder ${t.config.gamePath} is missing; nothing was started`;
    }
    expect(first(await t.check({ mode: "headless" }))).toBe(`not confirmed: ${expected}`);
    if (why === "loaded addon") expect(t.processes).not.toHaveBeenCalled();
    if (["loaded addon", "open", "gone", "read failed"].includes(why)) expect(t.identify).not.toHaveBeenCalled();
    expect(seam.spawn).not.toHaveBeenCalled();
    expect(t.pin).not.toHaveBeenCalled();
  });

  it("without script check options the stock compile keeps its cwd, arguments and sweep", async () => {
    const t = headless(listening(), { lane: "W1" });
    t.runs(MODULES);
    await compileRun(t.config, t.w.gproj);
    expect(seam.spawn.mock.calls[0]).toEqual([t.exe, t.args, expect.objectContaining({ cwd: dirname(t.exe) })]);
    expect(seam.sweep).toHaveBeenCalledWith(t.config, t.logs);
    mkdirSync(t.config.gamePath);
    await t.check();
    expect(seam.spawn.mock.calls[1][0]).toBe(t.exe);
    expect(seam.spawn.mock.calls[1][2].cwd).toBe(t.config.gamePath);
    expect(seam.sweep).toHaveBeenCalledTimes(2);
  });

  it("I9 auto with a port read and empty compiles the files on disk, and says no Workbench is on the port", async () => {
    const t = headless();
    t.runs(MODULES);
    const r = await t.check();
    expect(first(r)).toBe("compiled");
    expect(r.isError).toBeUndefined();
    expect(text(r)).toContain("Headless run on the files on disk; no Workbench is on port 5775.");
    expect(seam.spawn.mock.calls.map((c) => c.slice(0, 2))).toEqual([[t.exe, [...t.args.slice(0, -2), "-emcpRun", expect.stringMatching(/^[a-f0-9]{16}$/), ...t.args.slice(-2)]]]);
    expect(t.h.sent).toEqual([]);
  });

  it("I9 mode headless names an unowned Workbench that listens as not reloaded and sends nothing", async () => {
    const t = headless(listening(PID));
    t.runs(MODULES);
    const r = await t.check({ mode: "headless", addonName: OWN, addonsDirs: [t.w.projects] });
    expect(first(r)).toBe("compiled");
    expect(text(r)).toContain("Headless run on the files on disk; Workbench PID 4242 on port 5775 was not reloaded.");
    expect(seam.spawn.mock.calls.map((c) => c[1])).toEqual([[...t.args.slice(0, -2), "-emcpRun", expect.stringMatching(/^[a-f0-9]{16}$/), ...t.args.slice(-2)]]);
    expect(t.h.sent).toEqual([]);
  });

  it("mode headless on a port that cannot be checked says any Workbench there was not reloaded", async () => {
    const t = headless();
    t.h.client.ownerProbe.platform = "linux";
    t.runs(MODULES);
    const r = await t.check({ mode: "headless" });
    expect(first(r)).toBe("compiled");
    expect(text(r)).toContain("Headless run on the files on disk; any Workbench on port 5775 (not checked) was not reloaded.");
    expect(t.h.sent).toEqual([]);
  });

  it("I12 headless while a Workbench is open is refused by the shared guard", async () => {
    const t = headless(listening(PID));
    vi.mocked(proc.findPids).mockReturnValueOnce([123]);
    vi.stubEnv("ENFUSION_WORKBENCH_LOCK", undefined);
    const r = await t.check({ mode: "headless" });
    expect(first(r)).toMatch(/^not confirmed: Workbench is open: PID 123 \(C:\\Other\\addon\.gproj\)\./);
    expect(text(r)).toContain("otherwise ask the user. mod compile with force: true runs anyway.");
    expect(seam.spawn).not.toHaveBeenCalled();
  });

  it("I12 the shared input checks refuse before any start", async () => {
    const t = headless();
    for (const [args, reason] of [
      [{ addonName: "Nope" }, "not confirmed: Addon not found."],
      [{ addonsDirs: ["relative"] }, "not confirmed: addonsDirs must be existing absolute folders"],
    ] as const) {
      expect(first(await t.check(args)).startsWith(reason)).toBe(true);
    }
    expect(seam.spawn).not.toHaveBeenCalled();
  });

  it("I13 own script broken: the same file, line and message as the live route, and the not-reloaded line", async () => {
    const t = headless();
    t.runs([W_VANILLA, E_OWN, E_OWN, E_KNOCK1, E_KNOCK2, CANT_GAME, ...SUMMARY], { exitCode: -1 });
    const r = await t.check();
    expect(first(r)).toBe("compile failed");
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("Errors: 3, warnings: 1.");
    expect(group(text(r), `### ${OWN}`)).toBe(`### ${OWN} (this addon): errors 1, warnings 0\n- error \`${PROBE}:5\` Can't find variable 'm_iMissing169'`);
    expect(text(r)).toContain(NOT_ON_DISK);
    expect(text(r)).toContain("no Workbench is on port 5775.");
    expect(text(r)).toContain("console.log");
  });

  it("warnings are parsed for every addon and listed for a matching path", async () => {
    const t = headless();
    t.runs([...MODULES, W_VANILLA, W_OWN]);
    const r = await t.check({ path: "scripts/game/mcpscriptcheck169" });
    const out = text(r);
    expect(first(r)).toBe("not clean");
    expect(out).toContain("Errors: 0, warnings: 2.");
    expect(out.split("\n").filter((l) => l.startsWith("- warning"))).toHaveLength(1);
  });

  it("a failed headless compile lists the addon's own warnings too", async () => {
    const t = headless();
    t.runs([...MODULES, W_OWN, CANT_GAME], { exitCode: -1 });
    const r = await t.check();
    expect(first(r)).toBe("compile failed");
    expect(text(r).split("\n").filter((l) => l.startsWith("- warning"))).toHaveLength(1);
  });

  it("names the dialog of a started Workbench that does not listen yet, and starts no compile", async () => {
    const t = headless();
    t.h.client.blockingDialog = async () => ({ text: "Could not initialize Steam platform.", dialogs: [] });
    const r = await t.check();
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("Could not initialize Steam platform.");
    expect(seam.spawn).not.toHaveBeenCalled();
  });

  it("a finished headless compile is judged on the addon's own errors", async () => {
    const t = headless();
    t.runs([...MODULES, '09:00:00.000   SCRIPT    (E): @"Scripts/Game/Engine.c,2": engine noise']);
    const r = await t.check();
    expect(first(r)).toBe("compiled");
    expect(r.isError).toBeFalsy();
    expect(text(r)).toContain("Errors: 1, warnings: 0.");
    expect(text(r)).not.toContain("engine noise");
  });

  it("I21 a headless log path with .. is never joined", async () => {
    const t = headless();
    file(join(t.w.projects, "outside.c"));
    t.runs(['09:00:00.000   SCRIPT    (E): @"../outside.c,1": m', CANT_GAME], { exitCode: -1 });
    expect(text(await t.check())).toContain("### unknown (path not checked): errors 1");
  });

  it("I26 headless: one tuple as warning and error is one error", async () => {
    for (const pair of [["W", "E"], ["E", "W"]]) {
      const t = headless();
      t.runs([...MODULES, ...pair.map((l) => `09:00:00.000   SCRIPT    (${l}): @"Scripts/Game/Both.c,2": same`)]);
      const r = await t.check({ path: "Scripts/" });
      expect(first(r)).toBe("compiled");
      expect(text(r)).toContain("Errors: 1, warnings: 0.");
      expect(text(r)).not.toContain("- warning");
    }
  });

  const NO_LOG = "not confirmed: the run's log could not be identified";
  it("successive headless checks each judge their own nonce-bearing log", async () => {
    const t = headless();
    const nonces: string[] = [];
    seam.spawn.mockImplementation((_exe: string, args: string[]) => {
      nonces.push(args[args.indexOf("-emcpRun") + 1]);
      t.logFolder(STARTED + 1000 * nonces.length, [cliParams(args), ...MODULES, ...(nonces.length === 2 ? [E_OWN] : [])]);
      return exits(0);
    });
    expect(first(await t.check())).toBe("compiled");
    expect(first(await t.check())).toBe("compile failed");
    expect(new Set(nonces).size).toBe(2);
  });
  const NOT_COMPLETE = "not confirmed: the compile did not complete in the log";
  const peer = "not confirmed: the log may be shared with Workbench PID 77 (started in the same second or the second before)";
  type T = ReturnType<typeof headless>;
  type Case = [string, (t: T) => void, string];
  const E = [E_OWN, CANT_GAME];
  const headed = (head: (t: T, spawned: string[]) => string) => (t: T) => t.runs(MODULES, { head: (spawned) => [head(t, spawned)] });
  const writesNothing = () => void seam.spawn.mockImplementation(() => exits(0));
  const CASES: Case[] = [
    ["a peer log without the nonce", headed((t) => cliParams(t.args)), NO_LOG],
    ["a peer started during this run with another nonce", headed((_t, args) => cliParams(args.map((x, i) => args[i - 1] === "-emcpRun" ? x.replace(/^./, x[0] === "0" ? "1" : "0") : x))), NO_LOG],
    ["a peer that started before the spawn and exited before the read", (t) => {
      seam.spawn.mockImplementation(() => (t.logFolder(STARTED - 1_000, [cliParams(t.args), ...MODULES]), exits(0)));
      t.h.client.reloadProbe.processes = async () => [];
    }, NO_LOG],
    ["a matched header mixed with another launch and its error", (t) => t.runs([...MODULES, cliParams(t.args), E_OWN]), "not confirmed: the log may be shared"],
    ["2 no log folder", writesNothing, NO_LOG],
    ["2 an empty log", (t) => seam.spawn.mockImplementation(() => (t.logFolder(STARTED, []), exits(0))), NO_LOG],
    ["2 a log folder from before the spawn", (t) => (t.logFolder(STARTED - 1_000, [cliParams(t.args), ...MODULES]), writesNothing()), NO_LOG],
    ["2 (I24) a completed folder of the spawn's second that was already there", (t) => {
      vi.spyOn(Date, "now").mockReturnValue(STARTED + 300);
      t.logFolder(STARTED, [cliParams(t.args), ...MODULES]);
      writesNothing();
    }, NO_LOG],
    ["2 (I30) a completed folder that appears during the preflight", (t) => {
      seam.sweep.mockImplementation(() => void t.logFolder(STARTED, [cliParams(t.args), ...MODULES]));
      writesNothing();
    }, NO_LOG],
    ["a folder of the preflight beside the run's own log is not counted", (t) => {
      seam.sweep.mockImplementation(() => void t.logFolder(STARTED - 1_000, [cliParams(t.args), E_OWN]));
      t.runs(MODULES);
    }, "compiled"],
    ["a newer folder of another run does not judge this one", (t) => seam.spawn.mockImplementation((_exe: string, spawned: string[]) => {
      t.logFolder(STARTED, [cliParams(spawned), ...MODULES]);
      t.logFolder(STARTED + 60_000, [cliParams(["-gproj", join(t.w.root, "other", "addon.gproj")]), ...E]);
      return exits(0);
    }), "compiled"],
    ["2 a log of another run", headed((t, a) => cliParams(a.map((x) => (x === t.w.gproj ? join(t.w.root, "other", "addon.gproj") : x)))), NO_LOG],
    ["2 (I28) a warning that quotes the CLI Params record", headed((_t, a) => `09:35:55.700   SCRIPT    (W): @"Scripts/Game/A.c,1": CLI Params: ${a.join(" ")}`), NO_LOG],
    ["2 (I28) an ENGINE record with a severity", headed((_t, a) => `09:35:51.076   ENGINE    (W): CLI Params: ${a.join(" ")}`), NO_LOG],
    ["2 (I28) an ENGINE record that quotes the record", headed((_t, a) => record(`print: CLI Params: ${a.join(" ")}`)), NO_LOG],
    ["2 (I28) a line with no clock", headed((_t, a) => `CLI Params: ${a.join(" ")}`), NO_LOG],
    ["2 (I29) a gproj that only starts the same", headed((t, a) => cliParams(a.map((x) => (x === t.w.gproj ? `${x} -backup/addon.gproj` : x)))), NO_LOG],
    ["2 (I29) another -addonsDir", headed((t, a) => cliParams([...a.slice(0, -1), t.w.deps])), NO_LOG],
    ["2 (I29) an -addonsDir that only starts the same", headed((_t, a) => cliParams([...a.slice(0, -1), `${a.at(-1)}-backup`])), NO_LOG],
    ["2 (I29) an extra argument", headed((_t, a) => cliParams([...a, "-extra"])), NO_LOG],
    ["2 (I29) no -addonsDir", headed((_t, a) => cliParams(a.slice(0, -2))), NO_LOG],
    ["(I31) two new folders that both match", (t) => seam.spawn.mockImplementation((_exe: string, spawned: string[]) => {
      t.logFolder(STARTED, [cliParams(spawned), ...MODULES]);
      t.logFolder(STARTED + 1_000, [cliParams(spawned), ...MODULES]);
      return exits(0);
    }), "not confirmed: the log may be shared"],
    ["4 errors beat a missing module line", (t) => t.runs([E_OWN], { exitCode: -1 }), "compile failed"],
    ["6 (I23) a warning that quotes all the evidence", (t) => t.runs([`09:35:55.700   SCRIPT    (W): @"Scripts/Game/A.c,1": Module: WorkbenchGame Module: Game Compiling Game scripts took: 1 ms`]), NOT_COMPLETE],
    ["6 (I23) other records that quote the evidence", (t) => t.runs([
      "09:35:55.700   SCRIPT       : print: Module: WorkbenchGame; Module: Game; Compiling Game scripts took: 1 ms",
      "09:35:55.701   SCRIPT    (W): Module: WorkbenchGame",
      "09:35:55.702   SCRIPT    (W): Module: Game",
      "09:35:55.703   SCRIPT       : Compiling Game scripts took: 1 ms",
      "Module: Game, Can't compile, SCRIPT (E): quoted on a line that is no record",
    ]), NOT_COMPLETE],
    ["5 quoted failure text is not a failure", (t) => t.runs([...MODULES, '09:35:55.700   SCRIPT       : print: Can\'t compile "Game" script module! SCRIPT (E): x']), "compiled"],
    ["6 a took line without a finite time", (t) => t.runs([...MODULES.slice(0, 2), "09:35:55.679   PROFILING    : Compiling Game scripts took: ms"]), NOT_COMPLETE],
    ["3 a Workbench started in the folder's second", (t) => (t.runs(E), (t.h.client.reloadProbe.processes = async () => [{ pid: 77, created: STARTED }])), peer],
    ["3 a Workbench started in the second before", (t) => (t.runs(MODULES), (t.h.client.reloadProbe.processes = async () => [{ pid: 77, created: STARTED - 1_000 }])), peer],
    ["4 errors with exit 0 and every module line", (t) => t.runs([...MODULES, E_OWN]), "compile failed"],
    ["4 only a Can't compile line", (t) => t.runs([...MODULES, CANT_GAME]), "compile failed"],
    ["6 no module lines", (t) => t.runs([]), NOT_COMPLETE],
    ["6 no WorkbenchGame module line", (t) => t.runs(MODULES.slice(1)), NOT_COMPLETE],
    ["6 no Game module line (GameLib is not it)", (t) => t.runs([MODULES[0], "09:35:54.268    SCRIPT       : Module: GameLib; loaded 512x files", MODULES[2]]), NOT_COMPLETE],
    ["6 no took line", (t) => t.runs(MODULES.slice(0, 2)), NOT_COMPLETE],
    ["6 a non-zero exit", (t) => t.runs(MODULES, { exitCode: 3 }), NOT_COMPLETE],
  ];
  it.each(CASES)("I14 case %s", async (_n, set, expected) => {
    const t = headless();
    set(t);
    const r = await t.check();
    expect(first(r)).toBe(expected);
    expect(r.isError).toBe(expected === "compiled" ? undefined : true);
    expect(seam.spawn).toHaveBeenCalledTimes(1);
  });

  it("I14 a run that cannot start", async () => {
    const t = headless();
    rmSync(t.exe);
    expect(first(await t.check())).toMatch(/^not confirmed: Workbench not found/);
    expect(seam.spawn).not.toHaveBeenCalled();
  });

  async function stays(t: T, lines: string[], win?: import("../../src/watchdog/win-helper.js").HelperWin) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const child = Object.assign(new EventEmitter(), { pid: win ? 4242 : undefined, kill: () => child.emit("close", 0, null) });
    seam.spawn.mockImplementation((exe: string, spawned: string[]) => {
      t.logFolder(STARTED, [cliParams(spawned), ...lines]);
      if (win) {
        const row = { pid: 4242, ppid: 1, created: STARTED, cmd: "", exe };
        vi.mocked(proc.processInfo).mockReturnValue(row);
        vi.mocked(proc.launchProcessSnapshot).mockResolvedValue([row]);
        seam.windows.mockResolvedValue({ rows: [{ pid: row.pid, wins: [win] }] });
        seam.end.mockImplementation(async () => {
          vi.mocked(proc.launchProcessSnapshot).mockResolvedValue([]);
          child.kill();
          return undefined;
        });
      }
      return child;
    });
    const reply = t.check();
    while (!seam.spawn.mock.calls.length) await new Promise((r) => setImmediate(r));
    await vi.advanceTimersByTimeAsync(win ? 10_000 : 600_000);
    return reply;
  }

  it("I14 case 1 a timeout with partial errors", async () => {
    const t = headless();
    const r = await stays(t, E);
    expect(first(r)).toBe("not confirmed: the run timed out");
    expect(r.isError).toBe(true);
  });

  it("I14 case 1 a dialog with a complete log", async () => {
    const t = headless();
    const win = { hwnd: 7, cls: "#32770", text: "World data problem", visible: true, hung: false, children: [] };
    const r = await stays(t, MODULES, win);
    expect(first(r)).toBe('not confirmed: Workbench showed a dialog that nothing answered: Launch window "World data problem" (#32770)');
    expect(text(r)).toContain("ended and confirmed gone");
    expect(r.isError).toBe(true);
  });

  it("I14 case 5 the leak-assert end is judged by the log", async () => {
    const t = headless();
    const leak = { hwnd: 7, cls: "#32770", text: "Assert", visible: true, hung: false, children: [{ hwnd: 8, cls: "Static", text: LEAK_TEXT }, { hwnd: 9, cls: "Button", text: "&Ignore" }] };
    const r = await stays(t, MODULES, leak);
    expect(first(r)).toBe("compiled");
    expect(r.isError).toBeFalsy();
  });

  it.each([["no -addonsDir at all", undefined], ["an empty addonsDirs", []]])("headless with %s and none configured: other addons are unknown, never not found", async (_n, addonsDirs) => {
    const t = headless(listening(), { addonsDir: "" });
    t.runs([E_OWN, E_KNOCK1, CANT_GAME], { exitCode: -1 });
    const out = text(await t.check({ addonsDirs }));
    expect(seam.spawn.mock.calls[0][1]).toEqual([...t.args.slice(0, -2), "-emcpRun", expect.stringMatching(/^[a-f0-9]{16}$/)]);
    expect(out).toContain("### unknown (no addon roots): errors 1");
    expect(out).not.toContain("not found on disk");
  });
});

describe("registration", () => {
  it("I20 script_check is not on the profile tool list", () => {
    expect(PROFILE_TOOLS.map((t) => t.name)).not.toContain("script_check");
  });

  it("the description names the three outcomes and both routes", () => {
    const { description } = live();
    for (const part of ["'compiled'", "'compile failed'", "'not confirmed: <reason>'", "Live route", "Headless route", "Refused"]) expect(description).toContain(part);
    expect(description).not.toContain("\u2014");
  });
});

describe("script_check live through ValidateScripts", () => {
  const W_ENGINE = { error: "'GetPlayerPlatformKind' is obsolete", file: "Scripts/Game/Editor/X.c", line: 787 };
  const W_MINE = { error: "Variable 'unused169' is not used", file: PROBE, line: 7 };
  const E_MINE = { error: "Can't find variable 'm_iMissing169'", file: PROBE, line: 5 };
  function validating(reply: (config: unknown) => unknown) {
    const l = live();
    const impl = vi.mocked(l.h.client.rawCall).getMockImplementation()!;
    const configs: unknown[] = [];
    vi.mocked(l.h.client.rawCall).mockImplementation((async (f: string, p: Record<string, unknown> = {}, o?: object) => {
      if (f !== "ValidateScripts") return impl(f, p, o);
      configs.push(p.Configuration);
      return reply(p.Configuration);
    }) as never);
    return { ...l, configs };
  }

  it("checks WORKBENCH and HEADLESS, lists own lines first, counts engine noise, and sends no reload", async () => {
    const { h, check, configs } = validating((c) => ({ Errors: c === "HEADLESS" ? [E_MINE] : [], Warnings: [W_ENGINE, W_MINE] }));
    const r = await check({ mode: "live" });
    expect(configs).toEqual(["WORKBENCH", "HEADLESS"]);
    expect(first(r)).toBe("compile failed");
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("HEADLESS: errors 1, warnings 2");
    expect(text(r)).toContain(`- error \`${PROBE}:5\` Can't find variable 'm_iMissing169'`);
    expect(text(r)).toContain(`- warning \`${PROBE}:7\` Variable 'unused169' is not used`);
    expect(text(r)).not.toContain("GetPlayerPlatformKind");
    expect(text(r).indexOf(`### ${OWN} (this addon)`)).toBeLessThan(text(r).indexOf(NOT_ON_DISK));
    expect(h.count("ReloadScripts")).toBe(0);
    expect(h.count("marker")).toBe(0);
    expect(h.count("EMCP_WB_GetState")).toBe(0);
  });

  it("an error outside the addon is counted, not listed, and does not fail the addon", async () => {
    const { check } = validating(() => ({ Errors: [{ error: "engine E", file: "Scripts/Game/Engine.c", line: 1 }], Warnings: [] }));
    const r = await check({ mode: "live", configuration: "WORKBENCH" });
    expect(first(r)).toBe("compiled");
    expect(r.isError).toBeUndefined();
    expect(text(r)).toContain("WORKBENCH: errors 1, warnings 0");
    expect(text(r)).not.toContain("engine E");
  });

  it("judges every issue, not only the 500 the listing keeps", async () => {
    const many = Array.from({ length: 600 }, (_, i) => ({ ...W_ENGINE, line: i + 1 }));
    const { check } = validating(() => ({ Errors: [], Warnings: [...many, W_MINE] }));
    const r = await check({ mode: "live", configuration: "WORKBENCH" });
    expect(first(r)).toBe("not clean");
    expect(text(r)).toContain(`- warning \`${PROBE}:7\``);
  });

  it("a configuration that fails later keeps the earlier errors and never reloads", async () => {
    const { h, check } = validating((c) => { if (c === "HEADLESS") throw new WorkbenchError("broken reply", "PROTOCOL_ERROR"); return { Errors: [E_MINE], Warnings: [] }; });
    const r = await check({ mode: "live" });
    expect(first(r)).toBe("compile failed");
    expect(text(r)).toContain("HEADLESS was not validated: broken reply");
    expect(h.count("ReloadScripts")).toBe(0);
    const clean = validating((c) => { if (c === "HEADLESS") throw new WorkbenchError("broken reply", "PROTOCOL_ERROR"); return { Errors: [], Warnings: [] }; });
    expect(first(await clean.check({ mode: "live" }))).toBe("not confirmed: HEADLESS was not validated: broken reply");
  });

  it.skipIf(process.platform !== "win32")("an entry without a file is never a clean result, and an absolute own path is listed", async () => {
    const odd = validating(() => ({ Errors: [{ file: PROBE, line: 7 }], Warnings: [] }));
    expect(first(await odd.check({ mode: "live", configuration: "PC" }))).toMatch(/^not confirmed: PC returned an entry without a file or a message/);
    let dir = "";
    const abs = validating(() => ({ Errors: [{ ...E_MINE, file: "C:\\Deps\\Other\\X.c" }], Warnings: [{ ...W_MINE, file: join(dir, "Scripts", "My.c") }] }));
    dir = dirname(abs.w.gproj);
    const r = await abs.check({ mode: "live", configuration: "PC" });
    expect(first(r)).toBe("not clean");
    expect(text(r)).toContain(`- warning \`${join(dir, "Scripts", "My.c")}:7\``);
    expect(text(r)).not.toContain("X.c:5");
  });

  it("the reload fallback judges own issues past the listing cap, and an own error without a compile-failed line", async () => {
    const noise = Array.from({ length: 501 }, (_, i) => `09:00:00.000   SCRIPT    (W): @"Scripts/Game/A.c,${i}": w${i}`);
    const t = live();
    okWith(t.h, [...STARTS, ...noise, W_OWN, END]);
    const r = await t.check();
    expect(first(r)).toBe("not clean");
    expect(text(r)).toContain("Variable 'unused169' is not used");
    const e = live();
    okWith(e.h, [...STARTS, E_OWN, END]);
    expect(first(await e.check())).toBe("compile failed");
  });

  it("a Workbench without the server configuration is judged on WORKBENCH and the reply says what was not checked", async () => {
    const unknown = () => { throw new WorkbenchError("Workbench error: unknown configuration", "API_ERROR"); };
    const { h, check } = validating((c) => (c === "HEADLESS" ? unknown() : { Errors: [], Warnings: [] }));
    const r = await check({ mode: "live" });
    expect(first(r)).toBe("compiled");
    expect(r.isError).toBeUndefined();
    expect(text(r)).toContain("Server scripts were not checked: this Workbench has no HEADLESS configuration.");
    const asked = validating(unknown);
    const named = await asked.check({ mode: "live", configuration: "NOPE" });
    expect(first(named)).toBe("not confirmed: NOPE was not validated: Workbench error: unknown configuration");
    expect(named.isError).toBe(true);
    expect(h.count("ReloadScripts") + asked.h.count("ReloadScripts")).toBe(0);
  });

  it.each([
    ["own warning: not clean", [W_ENGINE, W_MINE], "not clean"],
    ["engine noise only: compiled", [W_ENGINE], "compiled"],
  ])("%s", async (_, warnings, verdict) => {
    const { check, configs } = validating(() => ({ Errors: [], Warnings: warnings }));
    const r = await check({ mode: "live", configuration: "PC" });
    expect(configs).toEqual(["PC"]);
    expect(first(r)).toBe(verdict);
    expect(r.isError).toBeUndefined();
  });
});
