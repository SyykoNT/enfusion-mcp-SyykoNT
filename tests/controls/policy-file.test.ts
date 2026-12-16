import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { caseSensitiveDir } from "../helpers/case-sensitive-dir.js";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join, parse, resolve, sep } from "node:path";
import type { Config } from "../../src/config.js";
import { loadPolicy, policyLocation, type ControlEntry } from "../../src/dialogs/policy.js";
import { controlsDeps, controlsRun } from "../../src/tools/wb-controls.js";
import { defaultDeps, dialogsAction } from "../../src/tools/wb-dialogs.js";
import type { UiNode } from "../../src/watchdog/win-helper.js";

const fail = vi.hoisted(() => ({ dir: undefined as string | undefined, tree: undefined as string | undefined }));
const pathKey = (p: string) => process.platform === "win32" ? p.toLowerCase() : p;
const real = (p: string) => pathKey(realpathSync.native(p));
vi.mock("node:fs", async (orig) => {
  const fs = await orig<typeof import("node:fs")>();
  return {
    ...fs,
    readdirSync: ((p: string, o?: object) => {
      const dir = pathKey(resolve(p));
      if (dir === fail.dir) throw Object.assign(new Error("EPERM: no listing"), { code: "EPERM" });
      if (dir !== fail.tree && fail.tree?.startsWith(dir.endsWith(sep) ? dir : dir + sep)) return [];
      return fs.readdirSync(p, o as never);
    }) as typeof fs.readdirSync,
  };
});

const folders = vi.hoisted(() => ({ downloads: undefined as string | undefined, home: undefined as string | undefined, extract: undefined as string | undefined, mission: undefined as string | undefined }));
vi.mock("../../src/config.js", async (orig) => {
  const c = await orig<typeof import("../../src/config.js")>();
  return {
    ...c,
    get SERVER_DOWNLOAD_DIR() {
      return folders.downloads ?? c.SERVER_DOWNLOAD_DIR;
    },
    get MCP_HOME() {
      return folders.home ?? c.MCP_HOME;
    },
  };
});
vi.mock("../../src/tools/pak-extract.js", async (orig) => {
  const m = await orig<typeof import("../../src/tools/pak-extract.js")>();
  return {
    ...m,
    get EXTRACT_ROOT() {
      return folders.extract ?? m.EXTRACT_ROOT;
    },
  };
});
vi.mock("../../src/tools/mission-server.js", async (orig) => {
  const m = await orig<typeof import("../../src/tools/mission-server.js")>();
  return {
    ...m,
    get MISSION_ROOT() {
      return folders.mission ?? m.MISSION_ROOT;
    },
  };
});

let base: string;
let config: Partial<Config> & { workbenchPort: number };
const dir = (...parts: string[]) => {
  const d = join(base, ...parts);
  mkdirSync(d, { recursive: true });
  return d;
};
const put = (folder: string, content: string | Buffer, name = "policy.json") => {
  const file = join(folder, name);
  writeFileSync(file, content);
  return file;
};

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "emcp-controls-"));
  folders.downloads = dir("server-downloads");
  folders.home = dir("mcp-home");
  folders.extract = dir("mcp-home", "scratch", "extract");
  folders.mission = dir("mcp-home", "mission-server");
  fail.tree = real(base);
  config = {
    workbenchPort: 5777,
    projectPath: dir("projects"),
    addonsDir: `${dir("addons-a")}, ${dir("addons-b")}`,
    packedPath: dir("packed"),
    serverPath: dir("server"),
    steamcmdPath: dir("steamcmd"),
    serverProfilePath: dir("server-profile"),
    clientProfilesRoot: dir("client-profiles"),
    crashLogsDir: dir("crash-logs"),
    workshopPath: dir("workshop"),
  };
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

const CONTROL: ControlEntry = { id: "mine", window: { className: "Qt683QWindowIcon", title: "World Editor" }, path: [{ type: "ToolBar", name: "", automationId: "" }, { type: "CheckBox", name: "Grid", automationId: "" }], action: "toggle" };
const DIALOG = { id: "dlg", windowClass: "Qt683QWindowIcon", title: "Notice", bodyHash: "0".repeat(64), buttons: ["OK"], button: "OK" };
const FILE = (controls: unknown = [CONTROL], over: object = {}) => ({ version: 2, controls, ...over });

const load = (file: string, mode?: string) => loadPolicy(policyLocation(config), { ENFUSION_DIALOG_POLICY: file, ENFUSION_DIALOG_MODE: mode });
const loaded = (content: unknown) => load(put(dir("plain"), typeof content === "string" || Buffer.isBuffer(content) ? content : JSON.stringify(content)));

const NOT_ALLOWED = "is not allowed: a control entry names its window, path and action exactly";
const NEEDS = 'controls.0: an entry needs "id", "window" (with "className" and "title"), "path" and "action"';
const ACTION = "controls.0.action: must be one of invoke, toggle, set_text, expand, collapse, select, menu";
const one = (over: object) => FILE([{ ...CONTROL, ...over }]);
const without = (key: keyof ControlEntry) => FILE([Object.fromEntries(Object.entries(CONTROL).filter(([k]) => k !== key))]);
const steps = (...path: object[]) => one({ path });
const S = CONTROL.path[1];
const long = "x".repeat(301);
const DEEP_ARRAYS = `${"[".repeat(8000)}"\\uD800"${"]".repeat(8000)}`;
const DEEP_OBJECTS = `${'{"a":'.repeat(8000)}"\\uD800"${"}".repeat(8000)}`;
const ENTRY_NEEDS = 'entries.0: an entry needs "windowClass" (the window class), "title" (the exact title), "bodyHash" (the body hash wb_dialogs shows) and "buttons" (every body button name, each once)';

const BAD: [string, unknown, string][] = [
  ["unknown entry key", one({ extra: 1 }), `controls.0: "extra" ${NOT_ALLOWED}`],
  ["items", one({ items: [] }), `controls.0: "items" ${NOT_ALLOWED}`],
  ["unknown window key", one({ window: { ...CONTROL.window, titleContains: "x" } }), `controls.0: "titleContains" ${NOT_ALLOWED}`],
  ["unknown step key", steps(CONTROL.path[0], { ...S, className: "x" }), `controls.0.path.1: "className" ${NOT_ALLOWED}`],
  ["no id", without("id"), NEEDS],
  ["no window", without("window"), NEEDS],
  ["no path", without("path"), NEEDS],
  ["no action", without("action"), NEEDS],
  ["no title", one({ window: { className: "c" } }), NEEDS],
  ["no className", one({ window: { title: "t" } }), NEEDS],
  ["empty path", one({ path: [] }), "controls.0.path: must hold 1 to 25 steps"],
  ["26 steps", one({ path: Array(26).fill(S) }), "controls.0.path: must hold 1 to 25 steps"],
  ["empty title", one({ window: { ...CONTROL.window, title: "" } }), 'controls.0: "title" must be 1 to 300 characters'],
  ["long className", one({ window: { ...CONTROL.window, className: long } }), 'controls.0: "className" must be 1 to 300 characters'],
  ["empty type", steps({ ...S, type: "" }), 'controls.0.path.0: "type" must be 1 to 300 characters'],
  ["empty last name", steps(CONTROL.path[0], { ...S, name: "" }), 'controls.0.path.1: "name" must be 1 to 300 characters'],
  ["long inner name", steps({ ...S, name: long }, S), 'controls.0.path.0: "name" must be 0 to 300 characters'],
  ["long automationId", steps({ ...S, automationId: long }), 'controls.0.path.0: "automationId" must be 0 to 300 characters'],
  ["length in code units", steps({ ...S, name: "\ud83d\ude00".repeat(151) }), 'controls.0.path.0: "name" must be 1 to 300 characters'],
  ["title bar", steps({ type: "TitleBar", name: "", automationId: "" }, S), "controls.0.path: a title bar control cannot be named"],
  ["action", one({ action: "press" }), ACTION],
  ["101 entries", FILE(Array.from({ length: 101 }, (_, i) => ({ ...CONTROL, id: `c${i}` }))), "controls: at most 100 entries"],
  ["auto names a control", FILE([CONTROL], { auto: ["mine"] }), 'auto names "mine", a control entry; only dialog entries can be answered by the watcher'],
  ["lossy title", JSON.stringify(one({ window: { ...CONTROL.window, title: "T" } })).replace('"T"', '"\\uD800"'), "controls.0.window.title: not well-formed text"],
  ["lossy step name", JSON.stringify(steps({ ...S, name: "N" })).replace('"N"', '"a\\uD800"'), "controls.0.path.0.name: not well-formed text"],
  ["U+FFFD step id", steps({ ...S, automationId: "\ufffd" }), "controls.0.path.0.automationId: not well-formed text"],
  ["U+FFFD deeper than any key", one({ path: [{ ...S, more: { deep: ["\ufffd"] } }] }), "controls.0.path.0.more.deep.0: not well-formed text"],
  ["id twice in controls", FILE([CONTROL, CONTROL]), 'entry id "mine" is used twice or is a built-in id'],
  ["id of a dialog entry", FILE([{ ...CONTROL, id: "dlg" }], { entries: [DIALOG] }), 'entry id "dlg" is used twice or is a built-in id'],
  ["a built-in id", one({ id: "register-cancel" }), 'entry id "register-cancel" is used twice or is a built-in id'],
  ["version 1", { ...FILE(), version: 1 }, 'version 1 body hashes do not include depth; copy "bodyHash" again from wb_dialogs and set "version": 2'],
  ["byte FF", Buffer.concat([Buffer.from('{"version":2,"controls":[{"id":"'), Buffer.from([0xff]), Buffer.from('"}]}')]), "not valid UTF-8"],
  ["id grammar", one({ id: "Mine" }), "controls.0.id: id must be lower case letters, digits and hyphens"],
  ["step name number", steps({ ...S, name: 1 }), "controls.0.path.0.name: Expected string, received number"],
  ["step without automationId", steps({ type: "a", name: "b" }), "controls.0.path.0.automationId: Required"],
  ["8,000 arrays under controls", `{"version":2,"controls":[${DEEP_ARRAYS}]}`, `controls.0${".0".repeat(8000)}: not well-formed text`],
  ["8,000 objects under controls", `{"version":2,"controls":[${DEEP_OBJECTS}]}`, `controls.0${".a".repeat(8000)}: not well-formed text`],
  ["8,000 arrays under entries", `{"version":2,"entries":[${DEEP_ARRAYS}]}`, ENTRY_NEEDS],
  ["8,000 objects under entries", `{"version":2,"entries":[${DEEP_OBJECTS}]}`, ENTRY_NEEDS],
];

describe("R-12: each load-time reason makes the whole file bad, word for word", () => {
  it.each(BAD)("%s", (_name, content, reason) => {
    const p = loaded(content);
    expect(p.bad).toBe(`ENFUSION_DIALOG_POLICY ${join(base, "plain", "policy.json")}: ${reason}`);
    expect(p.controls).toEqual([]);
    expect(p.entries).toEqual([]);
  });

  it("a good file loads its control entries; an empty last-but-one name and 300 characters are fine", () => {
    const p = loaded(FILE([CONTROL, { ...CONTROL, id: "b", path: [{ ...S, name: "x".repeat(300) }] }], { entries: [DIALOG] }));
    expect(p.bad).toBeUndefined();
    expect(p.controls[0]).toEqual(CONTROL);
    expect(p.entries).toHaveLength(1);
    expect(loaded({ version: 2 }).controls).toEqual([]);
  });

  const node = (type: string, name: string, children: UiNode[] = []): UiNode => ({ type, name, automationId: "", className: "", enabled: true, patterns: ["Toggle"], runtimeId: [], children });
  const own = async () => ({ state: "owned" as const, pid: 4100, proc: { pid: 4100, ppid: 1, cmd: "", created: 1000 }, why: "started by this MCP" });
  const main = { hwnd: 4, cls: "Qt683QWindowIcon", text: "World Editor", visible: true, hung: false, enabled: true, owner: 0, ownerEnabled: null };
  const dialog = { ...main, hwnd: 5, cls: "#32770", text: "Notice" };
  const helper = {
    windows: async () => ({ wins: [main, dialog] }),
    tree: async (_pid: number, hwnd: number) => ({ root: node("Window", hwnd === 4 ? main.text : dialog.text, [node("Button", "OK")]), nodes: 1, truncated: false }),
    sample: async () => ({ t: 1, alive: true, crs: [] }),
  };

  it("through the production deps of wb_controls and wb_dialogs: every control and dialog verdict is denied", async () => {
    vi.stubEnv("ENFUSION_DIALOG_MODE", "confirm");
    try {
      const both = BAD.map(([name, content, reason]) => ({ name, content, reason, folder: dir("both") }));
      const addon = dir("both-addon");
      put(addon, "", "a.gproj");
      const where = (d: string) => `the policy file lies inside an addon or a project folder (${real(d)}); keep it outside them`;
      both.push({ name: "in a root", content: FILE(), reason: where(join(base, "packed")), folder: dir("packed") });
      for (const parts of [["workshop"], ["mcp-home", "scratch", "extract"], ["mcp-home", "mission-server"], ["mcp-home", "captures"]]) {
        const folder = dir(...parts);
        both.push({ name: parts.join("/"), content: FILE(), reason: where(folder), folder });
      }
      both.push({ name: "in an addon", content: FILE(), reason: where(addon), folder: addon });
      both.push({ name: "unlisted ancestor", content: FILE(), reason: "the policy file's location could not be checked (EPERM: no listing); it is refused", folder: dir("both-locked") });
      const exe = put(dir("both-exe"), "", "Workbench.exe");
      for (const { name, content, reason, folder } of both) {
        const file = put(folder, typeof content === "string" || Buffer.isBuffer(content) ? content : JSON.stringify(content));
        fail.dir = name === "unlisted ancestor" ? real(folder) : undefined;
        vi.stubEnv("ENFUSION_DIALOG_POLICY", file);
        const whole = `ENFUSION_DIALOG_POLICY ${file}: ${reason}`;
        const controls = { ...controlsDeps(config), ownership: own, helper: { ...helper, identity: async () => ({ image: exe }) }, workbenchExes: [exe] } as unknown as Parameters<typeof controlsRun>[2];
        const selector = /w\d+\.1/.exec(await controlsRun({ page: 1 }, 5777, controls))![0];
        const listed = await controlsRun({ window: selector, page: 1 }, 5777, controls);
        const verdicts = listed.split("\n").filter((l) => l.startsWith("  - "));
        expect(verdicts, name).toEqual(["  - toggle: denied (policy: the policy cannot be used, see the note)"]);
        expect(listed, name).toContain(`note: the policy cannot be used, so every verdict is denied: ${JSON.stringify(whole)}`);
        const dialogs = (await dialogsAction({ includeCrashReporter: false }, 5777, { ...defaultDeps(config), ownership: own, helper } as never)).text;
        expect(dialogs, name).toContain(`note: the dialog policy cannot be used, so every verdict is denied: ${whole}`);
        expect(dialogs.split("\n").filter((l) => l.startsWith("  - button")), name).toEqual(['  - button "OK" enabled: denied']);
      }
    } finally {
      fail.dir = undefined;
      vi.unstubAllEnvs();
    }
  });
});

describe("R-13", () => {
  it("a bad mode is a bad policy", () => {
    const p = load(put(dir("plain"), JSON.stringify(FILE())), "stirct");
    expect(p.bad).toBe('ENFUSION_DIALOG_MODE "stirct" is not strict, confirm or open');
    expect(p.controls).toEqual([]);
  });
});

describe("G-2: names are compared without case and read with their own spelling", () => {
  const GOOD = JSON.stringify(FILE());
  const io = () => ({ read: vi.fn((f: string) => readFileSync(f)), size: vi.fn((f: string) => statSync(f).size) });
  const loadWith = (file: string, t: ReturnType<typeof io>) => loadPolicy(policyLocation(config), { ENFUSION_DIALOG_POLICY: file }, t.read, t.size);

  it.runIf(process.platform === "win32")("a configured path in another case than the file on disk loads it, and a configured root still holds it", () => {
    const onDisk = realpathSync.native(put(dir("Cased"), GOOD));
    const configured = join(base, "cased", "Policy.json");
    const t = io();
    expect(loadWith(configured, t).controls).toHaveLength(1);
    expect(t.size.mock.calls).toEqual([[onDisk]]);
    expect(t.read.mock.calls).toEqual([[onDisk]]);
    expect(policyLocation({ projectPath: join(base, "CASED") })(configured)).toEqual({ bad: expect.stringContaining("lies inside") });
  });

  it.runIf(process.platform === "win32")("in a case-sensitive folder the configured file is read, never its sibling in another case", (ctx) => {
    const { folder, reason } = caseSensitiveDir();
    if (!folder) return ctx.skip(reason);
    const previousTree = fail.tree;
    fail.tree = real(folder);
    ctx.onTestFinished(() => { fail.tree = previousTree; });
    const configured = put(folder, "not JSON", "Policy.json");
    put(folder, GOOD);
    const t = io();
    const p = loadWith(configured, t);
    expect(p.bad).toContain(`ENFUSION_DIALOG_POLICY ${configured}: is not JSON`);
    expect(p.controls).toEqual([]);
    expect(t.read.mock.calls).toEqual([[realpathSync.native(configured)]]);
    expect(realpathSync.native(configured).endsWith("Policy.json")).toBe(true);
    expect(loadWith(join(folder, "policy.json"), io()).controls).toHaveLength(1);
  });
});

describe("the Location rule", () => {
  const GOOD = JSON.stringify(FILE());
  const inside = (file: string, where: string) => `ENFUSION_DIALOG_POLICY ${file}: the policy file lies inside an addon or a project folder (${where}); keep it outside them`;
  const addon = (...parts: string[]) => {
    const root = dir(...parts);
    put(root, "", "Mod.GPROJ");
    return root;
  };

  it("refuses a file in an addon folder, two levels deep, in a test addon outside every configured root", () => {
    const root = addon("elsewhere", "TestAddon");
    const file = put(dir("elsewhere", "TestAddon", "a", "b"), GOOD);
    expect(load(file).bad).toBe(inside(file, real(root)));
    const direct = put(root, GOOD);
    expect(load(direct).bad).toBe(inside(direct, real(root)));
  });

  it("follows a junction from outside into an addon", () => {
    const root = addon("target-addon");
    put(root, GOOD);
    const link = join(dir("outside"), "link");
    symlinkSync(root, link, "junction");
    const file = join(link, "policy.json");
    expect(load(file).bad).toBe(inside(file, real(root)));
  });

  it("refuses a folder with no .gproj under each configured root, the second addons folder included", () => {
    for (const root of ["projects", "addons-a", "addons-b", "packed", "server", "steamcmd", "server-profile", "client-profiles", "crash-logs", "server-downloads", "workshop", "mcp-home/scratch/extract", "mcp-home/mission-server", "mcp-home/captures"]) {
      const file = put(dir(root, "sub"), GOOD);
      expect(load(file).bad, root).toBe(inside(file, real(join(base, root))));
    }
  });

  it("canonicalises a configured root that is a junction alias, and compares drive roots", () => {
    const target = dir("aliased");
    const alias = join(base, "alias");
    symlinkSync(target, alias, "junction");
    const file = put(target, GOOD);
    expect(policyLocation({ projectPath: alias })(file)).toEqual({ bad: expect.stringContaining(`(${real(target)})`) });
    const drive = parse(file).root;
    expect(policyLocation({ projectPath: drive })(file)).toEqual({ bad: expect.stringContaining(`(${real(drive)})`) });
  });

  it("loads a file outside every addon and root, a sibling that shares a root's name prefix included", () => {
    for (const folder of ["plain", "projects-extra", "mcp-home"]) {
      const file = put(dir(folder), GOOD);
      expect(load(file).bad, folder).toBeUndefined();
      expect(load(file).controls).toHaveLength(1);
    }
  });

  it("refuses when an ancestor cannot be listed or a root cannot be read", () => {
    const file = put(dir("locked", "inner"), GOOD);
    fail.dir = real(join(base, "locked"));
    try {
      expect(load(file).bad).toBe(`ENFUSION_DIALOG_POLICY ${file}: the policy file's location could not be checked (EPERM: no listing); it is refused`);
    } finally {
      fail.dir = undefined;
    }
    expect(load(file).bad).toBeUndefined();
    const unreadable = policyLocation({ ...config, packedPath: "C:\\x\u0000y" })(file);
    expect(unreadable).toEqual({ bad: expect.stringMatching(/^the policy file's location could not be checked \(.*\); it is refused$/) });
  });

  it("sizes and reads the one resolved path, and reads nothing when the check fails", () => {
    const file = put(dir("plain"), GOOD);
    const read = vi.fn((f: string) => readFileSync(f));
    const size = vi.fn((f: string) => statSync(f).size);
    expect(loadPolicy(policyLocation(config), { ENFUSION_DIALOG_POLICY: file }, read, size).bad).toBeUndefined();
    expect(size.mock.calls).toEqual([[realpathSync.native(file)]]);
    expect(read.mock.calls).toEqual([[realpathSync.native(file)]]);
    read.mockClear();
    size.mockClear();
    for (const parts of [["workshop"], ["mcp-home", "scratch", "extract"], ["mcp-home", "mission-server"], ["mcp-home", "captures"]]) {
      expect(loadPolicy(policyLocation(config), { ENFUSION_DIALOG_POLICY: put(dir(...parts), GOOD) }, read, size).bad, parts.join("/")).toContain("lies inside");
    }
    const refused = put(dir("projects"), GOOD);
    expect(loadPolicy(policyLocation(config), { ENFUSION_DIALOG_POLICY: refused }, read, size).bad).toContain("lies inside");
    expect(read).not.toHaveBeenCalled();
    expect(size).not.toHaveBeenCalled();
  });
});
