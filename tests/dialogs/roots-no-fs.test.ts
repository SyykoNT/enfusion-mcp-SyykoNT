import { beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => [] as string[]);
const broken = vi.hoisted(() => ({ lstat: false }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const wrap = Object.fromEntries(
    Object.entries(actual).map(([name, fn]) => {
      if (typeof fn !== "function") return [name, fn];
      const f = fn as ((...a: unknown[]) => unknown) & { native?: (...a: unknown[]) => unknown };
      const counted = Object.assign((...a: unknown[]) => {
        calls.push(name);
        if (broken.lstat && name === "lstatSync") throw Object.assign(new Error("EPERM: no look"), { code: "EPERM" });
        return f(...a);
      }, f);
      if (typeof f.native === "function") counted.native = (...a: unknown[]) => (calls.push(`${name}.native`), f.native!(...a));
      return [name, counted];
    })
  );
  return { ...wrap, default: wrap };
});

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../../src/config.js";
import { decide, loadPolicy, REGISTER_PROMPT, type DialogFacts, type RootCheck } from "../../src/dialogs/policy.js";
import { hashBody, readTree } from "../../src/dialogs/model.js";
import { writeRootCheck } from "../../src/dialogs/roots.js";
import { dialogActionRun, type ActionDeps } from "../../src/tools/wb-dialog-action.js";
import { dialogsAction, type DialogsDeps } from "../../src/tools/wb-dialogs.js";
import type { UiNode } from "../../src/watchdog/win-helper.js";
const HERE = (file: string) => ({ real: file });

const root = mkdtempSync(join(tmpdir(), "emcp-dgr-nofs-"));
process.env.USERPROFILE = process.env.HOME = join(root, "home");
const addon = join(root, "addons", "ExampleAddon");
mkdirSync(addon, { recursive: true });
writeFileSync(join(addon, "addon.gproj"), 'GameProject {\n GUID "5555666677778888"\n}\n');
const config = { projectPath: join(root, "projects"), gamePath: join(root, "game"), workbenchPath: join(root, "tools"), protectedAddons: [] } as unknown as Config;
writeFileSync(join(addon, "x.fbx"), "x");
const windows = process.platform === "win32";
const file = windows ? join(addon, "x.fbx") : "C:\\ExampleAddon\\x.fbx";
const other = windows ? join(addon, "y.fbx") : "C:\\ExampleAddon\\y.fbx";
const check = writeRootCheck(config);

beforeEach(() => {
  calls.length = 0;
});

describe("a path that is not a plain drive path never reaches the file system", () => {
  const TEXTS = [
    "Register \\\\srv\\share\\x.fbx as a model?",
    "Register \\\\?\\C:\\a\\x.fbx as a model?",
    "Register \\\\.\\PhysicalDrive0 as a model?",
    "Register \\\\?\\UNC\\srv\\share\\x.fbx as a model?",
    "Register \\Assets\\x.fbx as a model?",
    "Register $MyAddon:Assets/x.fbx as a model?",
    "Register Assets/x.fbx as a model?",
    "Register C:\\a\\x.fbx:stream as a model?",
    "Register \\\\srv\\share\\x.fbx and C:\\a\\y.fbx",
  ];

  it("writeRootCheck refuses each without one call to node:fs", () => {
    for (const t of TEXTS) {
      expect(check(t), t).toMatchObject({ ok: false });
      expect(calls, t).toEqual([]);
    }
  });

  it("a text with two files or a second path form makes no call either, whatever comes first", () => {
    for (const t of [`Register ${file} and Assets\\b.fbx?`, `Register ${file} and m.3ds`, `Register ${file} ,\\Bad\\b.fbx`, `Register ${file} and ${other}`]) {
      calls.length = 0;
      expect(check(t), t).toMatchObject({ ok: false });
      expect(calls, t).toEqual([]);
    }
  });

  it.runIf(windows)("the counter works: a plain drive path to an existing file inside an addon does reach the file system", () => {
    expect(check(`Register ${file} as a model?`)).toEqual({ ok: true });
    expect(calls).toContain("lstatSync");
    expect(calls).toContain("readdirSync");
    expect(check(`Register ${file} as a model`)).toEqual({ ok: true });
  });

  it.runIf(windows)("a plain drive path to a file that does not exist is refused after one existence check", () => {
    expect(check(`Register ${join(addon, "missing.fbx")} as a model?`)).toMatchObject({ ok: false, why: expect.stringContaining("does not exist") });
    expect(calls).toEqual(["lstatSync"]);
  });

  it("L8: a failed look refuses a drive path with the reason", () => {
    broken.lstat = true;
    try {
      expect(check(`Register ${file} as a model?`)).toMatchObject({ ok: false, why: expect.stringContaining("cannot be checked (EPERM: no look)") });
      expect(calls).toEqual(["lstatSync"]);
    } finally {
      broken.lstat = false;
    }
  });

  const node = (type: string, name: string, over: Partial<UiNode> = {}): UiNode => ({ type, name, automationId: "", className: "", enabled: true, patterns: [], runtimeId: [], children: [], ...over });
  const win = (hwnd: number, text: string, owner: number) => ({ hwnd, cls: "Qt683QWindowIcon", text, visible: true, hung: false, enabled: true, owner, ownerEnabled: owner ? false : null });
  const BUTTONS = ["as Model", "as Animation", "Cancel"];
  const TITLE = "Register Resource File(s)";
  const gateNodes = (text: string) => [{ depth: 0, type: "Text", name: text }, ...BUTTONS.map((name) => ({ depth: 0, type: "Button", name }))];
  const entriesFor = (text: string) => {
    const file = { version: 2, entries: BUTTONS.map((button, i) => ({ id: `e${i}`, windowClass: "Qt683QWindowIcon", title: TITLE, bodyHash: hashBody(gateNodes(text)), buttons: BUTTONS, button })) };
    return loadPolicy(HERE, { ENFUSION_DIALOG_POLICY: "C:\\p.json" }, () => Buffer.from(JSON.stringify(file)), () => 100);
  };
  const depsFor = (texts: string[], state: "owned" | "foreign", roots: RootCheck) =>
    ({
      ownership: async () => ({ state, pid: 4100, proc: { pid: 4100, ppid: 1, cmd: "", created: 1000 }, why: state === "owned" ? "started by this MCP" : "no launch record" }),
      helper: {
        windows: async () => ({ wins: [win(4, "World Editor", 0), win(5, TITLE, 4)] }),
        tree: async () => ({ root: node("Window", TITLE, { children: gateNodes(texts[0]).map((n) => node(n.type, n.name)) }), nodes: 1, truncated: false }),
        sample: async () => ({ t: 1, alive: true, crs: [] }),
      },
      processInfo: async (pid: number) => ({ pid, ppid: 4100, cmd: "", created: 2000 }),
      capMs: 8000,
      images: ["ArmaReforgerWorkbenchSteamDiag.exe"],
      ctx: () => ({ policy: entriesFor(texts[0]), roots }),
    }) as unknown as DialogsDeps;

  it("a wb_dialogs list of a register prompt naming a share path makes no file system call either", async () => {
    const deps = depsFor(["File \\\\srv\\share\\x.fbx is ambiguous. Do you want to register it as a model or as an animation?"], "owned", check);
    calls.length = 0;
    const r = await dialogsAction({ includeCrashReporter: false }, 5777, deps);
    expect(r.text).toContain('button "as Model" enabled: denied');
    expect(r.text).toContain('button "Cancel" enabled: allowed');
    expect(calls).toEqual([]);
  });

  it("a FOREIGN register prompt that names a good file makes no policy, root check or file system call, and every verdict is denied", async () => {
    const roots = vi.fn(check);
    const deps = depsFor([`Register ${file} as a model or as an animation?`], "foreign", roots);
    calls.length = 0;
    const r = await dialogsAction({ includeCrashReporter: false }, 5777, deps);
    expect(r.text).toContain("FOREIGN");
    expect(r.text).toContain('button "as Model" enabled: denied');
    expect(r.text).toContain('button "Cancel" enabled: denied');
    expect(roots).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it.runIf(windows)("an OWNED register prompt with two Model/Animation buttons checks the root once: the file system calls equal those of one check", async () => {
    const roots = vi.fn(check);
    const deps = depsFor([asText(file)], "owned", roots);
    calls.length = 0;
    check(`${asText(file)}`);
    const one = [...calls];
    expect(one).toContain("lstatSync");
    calls.length = 0;
    const r = await dialogsAction({ includeCrashReporter: false }, 5777, deps);
    expect(r.text).toContain('button "as Model" enabled: allowed');
    expect(r.text).toContain('button "as Animation" enabled: allowed');
    expect(r.text).toContain('button "Cancel" enabled: allowed');
    expect(roots).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(one);
  });

  const COLON = [`C:\\a\\x.fbx:s`, `C:\\a\\x.fbx::$DATA`, `C:\\a\\x.fbx:\u6d41`, `C:\\a\\x.fbx: `, `C:\\a\\x.fbx as: Model`, `${file}:s`, `${file}::$DATA`, `${file}:\u6d41`, `${file}: `, `${file} as: Model`];
  const asText = (path: string) => `File ${path} is ambiguous. Do you want to register it as a model or as an animation?`;

  it("I11: a colon after the file end denies in the root check with no file system call", () => {
    for (const t of COLON) {
      calls.length = 0;
      const r = check(`Register ${t}`);
      expect(r, t).toMatchObject({ ok: false, why: expect.stringContaining("colon after the file name") });
      expect(calls, t).toEqual([]);
    }
  });

  it("I11: in decide, in a wb_dialogs list and in wb_dialog_action the same texts deny, with zero file system calls and zero acts", async () => {
    const prompt = (text: string): DialogFacts => {
      const nodes = REGISTER_PROMPT.nodes.map((n) => node(n.type, n.name ?? text));
      nodes[2].children = nodes.splice(3, 3);
      const read = readTree(node("Window", REGISTER_PROMPT.title, { children: nodes }), false, { text: REGISTER_PROMPT.title, cls: REGISTER_PROMPT.windowClass });
      return { process: "workbench", windowClass: REGISTER_PROMPT.windowClass, title: REGISTER_PROMPT.title, text: read.texts.join("\n"), buttons: read.buttons.map((b) => b.name), structure: read.structure };
    };
    for (const t of COLON) {
      calls.length = 0;
      const text = asText(t);
      for (const name of ["as Model", "as Animation", "Cancel"]) {
        expect(decide(prompt(text), { kind: "button", name }, { policy: loadPolicy(HERE, { ENFUSION_DIALOG_MODE: "open" }), roots: check }), `${t} ${name}`).toMatchObject({ verdict: "denied", rule: "unmatched" });
      }
      expect(calls, `decide ${t}`).toEqual([]);

      const deps = depsFor([text], "owned", check);
      const listed = await dialogsAction({ includeCrashReporter: false }, 5777, deps);
      expect(listed.text, t).toContain('button "as Model" enabled: denied');
      expect(listed.text, t).toContain('button "Cancel" enabled: allowed');
      expect(calls, `list ${t}`).toEqual([]);

      const id = /id (dlg-[0-9a-f]{12})/.exec(listed.text)![1];
      const act = vi.fn();
      const r = await dialogActionRun({ id, button: "as Model" }, 5777, { ...deps, helper: { ...deps.helper, act }, sleep: async () => {}, now: Date.now, pressing: true } as unknown as ActionDeps);
      expect(r.isError, t).toBe(true);
      expect(r.text, t).toContain("refused. Policy:");
      expect(r.text, t).toContain("colon after the file name");
      expect(r.text, t).toContain("(entry e0)");
      expect(act, t).not.toHaveBeenCalled();
      expect(calls, `action ${t}`).toEqual([]);
    }
  });

  it("C4 seeded: 20,000 texts of a good inside path, 0 to 8 characters, a colon, 0 to 8 characters are all denied with zero file system calls", () => {
    const rng = (seed: number) => () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const alphabet = [..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789", "$", ":", " ", "\u00a0", "\u200b", "\u6d41", "\u4e2d", "\ud83d\ude00"];
    let denied = 0;
    calls.length = 0;
    for (const seed of [1, 2, 3, 4]) {
      const next = rng(seed);
      const run = () => Array.from({ length: Math.floor(next() * 9) }, () => alphabet[Math.floor(next() * alphabet.length)]).join("");
      for (let i = 0; i < 5000; i++) {
        const t = `${file}${run()}:${run()}`;
        if (check(t).ok === false) denied++;
        else throw new Error(`not denied: ${JSON.stringify(t)}`);
      }
    }
    expect(denied).toBe(20_000);
    expect(calls).toEqual([]);
  });
});
