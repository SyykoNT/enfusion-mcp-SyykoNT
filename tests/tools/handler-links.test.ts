import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, readdirSync, renameSync,
  rmdirSync, statSync, symlinkSync, unlinkSync, utimesSync, watch, writeFileSync, appendFileSync,
} from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";

vi.mock("../../src/utils/held-files.js", async (orig) => (await import("../helpers/held-by-looks.js")).heldWhereItCan(orig));

const sys = vi.hoisted(() => ({ unreadable: "", closed: 0 }));
vi.mock("../../src/utils/ps-helper.js", async (orig) => {
  const m = await orig<typeof import("../../src/utils/ps-helper.js")>();
  return {
    ...m,
    helper: (script: string) => {
      const h = m.helper(script);
      return { ...h, close: () => (sys.closed++, h.close()) };
    },
  };
});
vi.mock("node:fs", async (orig) => {
  const m = await orig<typeof import("node:fs")>();
  const readdirSync = ((path: unknown, ...rest: unknown[]) => {
    if (sys.unreadable && String(path) === sys.unreadable) throw Object.assign(new Error(`EIO: scandir '${path}' (test)`), { code: "EIO" });
    return (m.readdirSync as (...a: unknown[]) => unknown)(path, ...rest);
  }) as typeof m.readdirSync;
  return { ...m, readdirSync };
});

const { WorkbenchClient } = await import("../../src/workbench/client.js");
const { registerWbLaunch } = await import("../../src/tools/wb-launch.js");
const { heldSeam, hold } = await import("../../src/utils/held-files.js");
type Command = import("../../src/utils/held-files.js").Command;

const win = process.platform === "win32";
const H = join("Scripts", "WorkbenchGame", "EnfusionMCP");
const bundled = fileURLToPath(new URL("../../mod/Scripts/WorkbenchGame/EnfusionMCP", import.meta.url));
const BUNDLED = readdirSync(bundled).filter((f) => f.endsWith(".c")).sort();
const EXCLUDE_LINE = "Scripts/WorkbenchGame/EnfusionMCP/";
const PROTECTED = "5EB3564A02CE294F";
type Result = { content: { text: string }[]; isError?: boolean };

let root: string;
let projects: string;
let outside: string;
let sent: Command[];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "emcp-hl-"));
  projects = join(root, "projects");
  outside = join(root, "outside");
  mkdirSync(projects);
  mkdirSync(outside);
  writeFileSync(join(outside, "EMCP_X.c"), "sentinel");
  sent = [];
  heldSeam.before = (c) => void sent.push(c);
});
afterEach(() => {
  heldSeam.before = undefined;
  heldSeam.paused = undefined;
  heldSeam.lose = undefined;
  sys.unreadable = "";
  rmSync(root, { recursive: true, force: true });
});

const at = (act: (c: Command, kill: () => Promise<void>) => unknown) => {
  heldSeam.before = async (c, kill) => {
    sent.push(c);
    await act(c, kill);
  };
};
const mutations = () => sent.filter((c) => ["del", "put", "append"].includes(c.op) || (c.op === "open" && (c.create || c.pin)));

function addon(name: string, o: { files?: string[]; guid?: string } = {}) {
  const dir = join(projects, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "addon.gproj"), `GameProject {\n ID "${name}"\n GUID "${o.guid ?? "1111111111111111"}"\n}\n`);
  const files = o.files ?? ["EMCP_A.c", "EMCP_B.c"];
  if (files.length) mkdirSync(join(dir, H), { recursive: true });
  for (const f of files) writeFileSync(join(dir, H, f), `// ${name} ${f}\n`);
  return dir;
}

function tools(over: Partial<Config> = {}) {
  const config = { projectPath: projects, workbenchPath: join(root, "tools"), protectedAddons: [PROTECTED], ...over } as Config;
  const client = new WorkbenchClient("127.0.0.1", 1, config);
  const registered: Record<string, (a: Record<string, unknown>) => Promise<Result>> = {};
  registerWbLaunch({ registerTool: (n: string, _d: unknown, h: (typeof registered)[string]) => void (registered[n] = h) } as unknown as McpServer, config, client);
  const reply = (r: Result) => ({ first: r.content[0].text.split("\n")[0], text: r.content[0].text, isError: !!r.isError });
  const handlers = async (action: string, dir: string) => reply(await registered.wb_handlers({ action, gprojPath: join(dir, "addon.gproj") }));
  return {
    client,
    one: async (modDir: string) => reply(await registered.wb_cleanup({ modDir })),
    all: async () => reply(await registered.wb_cleanup({ all: true })),
    list: async () => reply(await registered.wb_cleanup({})),
    remove: (dir: string) => handlers("remove", dir),
    install: (dir: string) => handlers("install", dir),
    autoInstall: (dir?: string) => (client as unknown as { installHandlerScripts(d?: string): Promise<string | undefined> }).installHandlerScripts(dir),
  };
}
const names = (dir: string) => (existsSync(join(dir, H)) ? readdirSync(join(dir, H)).sort() : []);
const sentinel = () => [readdirSync(outside).sort(), readFileSync(join(outside, "EMCP_X.c"), "utf-8")];
const UNTOUCHED = [["EMCP_X.c"], "sentinel"];

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = lstatSync(p);
      const key = relative(dir, p);
      if (st.isSymbolicLink()) out[key] = "link";
      else if (st.isDirectory()) {
        out[key] = "dir";
        if (name !== ".git") walk(p);
      } else out[key] = readFileSync(p).toString("base64");
    }
  };
  walk(dir);
  return out;
}

function junctionAt(dir: string, part: "Scripts" | "WorkbenchGame" | "EnfusionMCP") {
  const parts = ["Scripts", "WorkbenchGame", "EnfusionMCP"];
  const n = parts.indexOf(part) + 1;
  const link = join(dir, ...parts.slice(0, n));
  rmSync(link, { recursive: true, force: true });
  mkdirSync(dirname(link), { recursive: true });
  const below = join(outside, ...parts.slice(n));
  if (below !== outside) {
    mkdirSync(below, { recursive: true });
    writeFileSync(join(below, "EMCP_X.c"), "sentinel");
  }
  symlinkSync(outside, link, "junction");
  return { link, file: join(below, "EMCP_X.c") };
}

const refusedNaming = (r: { first: string; text: string; isError: boolean }, link: string) => {
  expect([r.first, r.isError]).toEqual(["**Cleanup refused**", true]);
  expect(r.text).toContain(`${link} is a junction, link or other reparse point`);
  expect(r.text).toContain("Nothing was deleted.");
};

describe.each([undefined, "W1"])("lane %j", (lane) => {
  it("H1: cleanup of one addon, all addons and remove delete the handler files, keep the folder and say complete", async () => {
    for (const call of ["one", "all", "remove"] as const) {
      const a = addon(`A${call}`, { files: ["EMCP_A.c", "EMCP_A.c.meta", "SYK_Own.c"] });
      const t = tools({ lane });
      const r = call === "all" ? await t.all() : await t[call](a);
      expect([r.first, r.isError], r.text).toEqual(["**Cleanup Complete**", false]);
      expect(names(a)).toEqual(["SYK_Own.c"]);
      unlinkSync(join(a, H, "SYK_Own.c"));
      expect(existsSync(join(a, H))).toBe(true);
    }
  });

  it.each(["Scripts", "WorkbenchGame", "EnfusionMCP"] as const)("H2: a junction at %s refuses cleanup and remove before the first delete", async (part) => {
    const a = addon("A");
    const { link, file } = junctionAt(a, part);
    const t = tools({ lane });
    for (const r of [await t.one(a), await t.all(), await t.remove(a)]) refusedNaming(r, link);
    expect(readFileSync(file, "utf-8")).toBe("sentinel");
    expect(mutations()).toEqual([]);
  });

  it.each(["Scripts", "WorkbenchGame", "EnfusionMCP"] as const)("H9: a junction at %s refuses the list, which names none of its target's files", async (part) => {
    const a = addon("A");
    const { link } = junctionAt(a, part);
    const listed = await tools({ lane }).list();
    expect(listed.text).not.toMatch(/Handler scripts are installed|No handler scripts installed|EMCP_X/);
    refusedNaming(listed, link);
    expect(mutations()).toEqual([]);
  });
});

let canSymlink = true;
{
  const probe = mkdtempSync(join(tmpdir(), "emcp-hl-probe-"));
  try {
    symlinkSync(probe, join(probe, "l"), "dir");
    unlinkSync(join(probe, "l"));
  } catch {
    canSymlink = false;
  }
  rmSync(probe, { recursive: true, force: true });
}

it.skipIf(!canSymlink)("H3: a symbolic link at the handler folder is refused like a junction", async () => {
  const a = addon("A", { files: [] });
  mkdirSync(join(a, "Scripts", "WorkbenchGame"), { recursive: true });
  symlinkSync(outside, join(a, H), "dir");
  refusedNaming(await tools().one(a), join(a, H));
  expect(sentinel()).toEqual(UNTOUCHED);
});

describe("validation of every addon before the first delete", () => {
  it.each([
    ["A_ordinary", "Z_linked"],
    ["Z_ordinary", "A_linked"],
  ])("H4: all=true deletes nothing with %s and %s", async (ordinary, linked) => {
    const a = addon(ordinary);
    const { link } = junctionAt(addon(linked), "EnfusionMCP");
    refusedNaming(await tools().all(), link);
    expect(names(a)).toEqual(["EMCP_A.c", "EMCP_B.c"]);
    expect(sentinel()).toEqual(UNTOUCHED);
  });

  it.each(["an empty target", "a dangling link"])("V2: a linked handler folder with %s is refused, not taken as no handlers", async (what) => {
    const a = addon("A", { files: [] });
    const target = join(root, "target");
    mkdirSync(target);
    mkdirSync(join(a, "Scripts", "WorkbenchGame"), { recursive: true });
    symlinkSync(target, join(a, H), "junction");
    if (what === "a dangling link") rmdirSync(target);
    const t = tools();
    for (const r of [await t.one(a), await t.all(), await t.list(), await t.remove(a)]) refusedNaming(r, join(a, H));
  });

  it("V2: an enumeration that fails after an ordinary addon was found refuses; a partial list is never used", async () => {
    const a = addon("A_first");
    const b = addon("B_second");
    sys.unreadable = join(b, H);
    const t = tools();
    for (const r of [await t.all(), await t.list()]) {
      expect([r.first, r.isError]).toEqual(["**Cleanup refused**", true]);
      expect(r.text).toContain(join(b, H));
    }
    sys.unreadable = "";
    expect([names(a), names(b)]).toEqual([["EMCP_A.c", "EMCP_B.c"], ["EMCP_A.c", "EMCP_B.c"]]);
  });

  it("V2: list-only writes nothing, a pin file included", async () => {
    addon("A");
    const before = snapshot(projects);
    expect((await tools().list()).first).toBe("**Handler scripts are installed in 1 addon**");
    expect(mutations()).toEqual([]);
    expect(snapshot(projects)).toEqual(before);
  });

  it("V3, H6: only regular EMCP_*.c and .meta entries go; a hard link loses only this name", async () => {
    const a = addon("A", { files: ["EMCP_A.c", "EMCP_A.c.meta", "EMCP_notes.txt"] });
    mkdirSync(join(a, H, "EMCP_dir.c"));
    writeFileSync(join(a, H, "EMCP_dir.c", "in.c"), "in");
    symlinkSync(outside, join(a, H, "EMCP_link.c"), "junction");
    writeFileSync(join(root, "linked.c"), "shared bytes");
    linkSync(join(root, "linked.c"), join(a, H, "EMCP_hard.c"));
    const r = await tools().one(a);
    expect([r.first, r.isError], r.text).toEqual(["**Cleanup Complete**", false]);
    expect(names(a)).toEqual(["EMCP_dir.c", "EMCP_link.c", "EMCP_notes.txt"]);
    expect(r.text).toContain("Left in place (not a regular file):");
    expect(r.text).toContain("EMCP_link.c");
    expect(readFileSync(join(root, "linked.c"), "utf-8")).toBe("shared bytes");
    expect(readFileSync(join(a, H, "EMCP_dir.c", "in.c"), "utf-8")).toBe("in");
    expect(sentinel()).toEqual(UNTOUCHED);
  });

  it("V6: a protected addon is refused alone, skipped by all, and removable with wb_handlers; unrelated files stay", async () => {
    const p = addon("CRF", { guid: PROTECTED, files: ["EMCP_A.c", "SYK_Own.c"] });
    const a = addon("A");
    const t = tools();
    const single = await t.one(p);
    expect([single.first, single.isError]).toEqual(["**Cleanup refused**", true]);
    expect(single.text).toContain("protected addon");
    const bulk = await t.all();
    expect([bulk.first, bulk.isError]).toEqual(["**Cleanup Complete**", false]);
    expect(bulk.text).toContain("Kept (protected, ENFUSION_PROTECTED_ADDONS)");
    expect([names(a), names(p)]).toEqual([[], ["EMCP_A.c", "SYK_Own.c"]]);
    expect((await t.remove(p)).first).toBe("**Cleanup Complete**");
    expect(names(p)).toEqual(["SYK_Own.c"]);
    junctionAt(p, "EnfusionMCP");
    refusedNaming(await t.remove(p), join(p, H));
    expect(sentinel()).toEqual(UNTOUCHED);
  });
});

describe("F7: discovery and every ancestor, before a child is called absent", () => {
  it("a missing Scripts under a linked projects root is refused, not a successful no-op", async () => {
    const real = join(root, "real-projects");
    mkdirSync(real);
    rmdirSync(projects);
    symlinkSync(real, projects, "junction");
    const a = addon("A", { files: [] });
    const t = tools();
    for (const r of [await t.one(a), await t.all(), await t.list(), await t.remove(a)]) refusedNaming(r, projects);
    mkdirSync(join(a, H), { recursive: true });
    writeFileSync(join(a, H, "EMCP_A.c"), "x");
    for (const r of [await t.one(a), await t.all(), await t.list(), await t.remove(a)]) refusedNaming(r, projects);
    expect(names(a)).toEqual(["EMCP_A.c"]);
  });

  it.each(["an empty linked root", "a dangling linked root", "a missing root beneath a link"])("%s refuses the list and all, naming the link", async (what) => {
    const real = join(root, "real-projects");
    if (what !== "a dangling linked root") mkdirSync(real);
    rmdirSync(projects);
    symlinkSync(real, projects, "junction");
    const t = tools(what === "a missing root beneath a link" ? { projectPath: join(projects, "not-there") } : {});
    for (const r of [await t.all(), await t.list()]) refusedNaming(r, projects);
    await expect(t.client.listInstalledHandlerMods()).rejects.toThrow(`${projects} is a junction, link or other reparse point`);
    expect(existsSync(real) ? readdirSync(real) : []).toEqual([]);
  });

  it.each(["an empty root", "a missing root"])("%s that is an ordinary folder path is a successful empty result", async (what) => {
    const t = tools(what === "a missing root" ? { projectPath: join(projects, "not-there") } : {});
    const [all, list] = [await t.all(), await t.list()];
    expect([all.first, all.isError], all.text).toEqual(["**Nothing to clean**", false]);
    expect([list.isError, list.text.includes("No handler scripts installed")], list.text).toEqual([false, true]);
    expect(await t.client.projectAddons()).toEqual([]);
  });

  it.each(["with handlers", "with no Scripts"])("a linked addon root %s is refused by the list and all, and nothing is deleted", async (what) => {
    const a = addon("A_ordinary");
    const target = join(root, "elsewhere");
    mkdirSync(target);
    writeFileSync(join(target, "addon.gproj"), "GameProject {\n}\n");
    if (what === "with handlers") {
      mkdirSync(join(target, H), { recursive: true });
      writeFileSync(join(target, H, "EMCP_X.c"), "sentinel");
    }
    const link = join(projects, "Z_linked");
    symlinkSync(target, link, "junction");
    const t = tools();
    for (const r of [await t.all(), await t.list(), await t.one(link)]) refusedNaming(r, link);
    expect(names(a)).toEqual(["EMCP_A.c", "EMCP_B.c"]);
    if (what === "with handlers") expect(readFileSync(join(target, H, "EMCP_X.c"), "utf-8")).toBe("sentinel");
  });
});

describe.runIf(win)("the holds during the deletes", () => {
  const acting = (c: Command) => c.op === "open" && !!c.expect;

  it("H5a: a folder swapped for a junction after the check and before the hold refuses, deleting nothing", async () => {
    const a = addon("A");
    const moved = join(root, "moved");
    at((c) => {
      if (!acting(c)) return;
      renameSync(join(a, H), moved);
      symlinkSync(outside, join(a, H), "junction");
    });
    const r = await tools().one(a);
    refusedNaming(r, join(a, H));
    expect(readdirSync(moved).sort()).toEqual(["EMCP_A.c", "EMCP_B.c"]);
    expect(sentinel()).toEqual(UNTOUCHED);
  });

  it("Q4: another ordinary folder substituted before the hold refuses, deleting nothing", async () => {
    const a = addon("A");
    const moved = join(root, "moved");
    at((c) => {
      if (!acting(c)) return;
      renameSync(join(a, H), moved);
      mkdirSync(join(a, H));
      writeFileSync(join(a, H, "EMCP_A.c"), "other");
    });
    const r = await tools().one(a);
    expect([r.first, r.isError]).toEqual(["**Cleanup refused**", true]);
    expect(r.text).toContain("is not the folder that was checked");
    expect([names(a), readdirSync(moved).sort()]).toEqual([["EMCP_A.c"], ["EMCP_A.c", "EMCP_B.c"]]);
  });

  it("H5b: the held folder and its parents cannot be renamed; after the call they can", async () => {
    const a = addon("A");
    const tried: string[] = [];
    at((c) => {
      if (c.op !== "del" || tried.length) return;
      for (const dir of [join(a, H), join(a, "Scripts"), a]) {
        try {
          renameSync(dir, `${dir}-x`);
          tried.push(`renamed ${dir}`);
        } catch (e) {
          tried.push((e as NodeJS.ErrnoException).code!);
        }
      }
    });
    expect((await tools().one(a)).first).toBe("**Cleanup Complete**");
    expect(tried).toHaveLength(3);
    for (const code of tried) expect(["EBUSY", "EPERM", "EACCES"]).toContain(code);
    renameSync(join(a, H), join(a, "moved-after"));
    expect(existsSync(join(a, "moved-after"))).toBe(true);
  });

  it("H5c: a holder that ended before the delete deletes nothing, and no delete is made by path", async () => {
    const a = addon("A");
    writeFileSync(join(outside, "EMCP_A.c"), "sentinel 2");
    at(async (c, kill) => {
      if (c.op === "del") await kill();
    });
    const r = await tools().one(a);
    expect([r.first, r.isError], r.text).toEqual(["**Cleanup refused**", true]);
    expect(r.text).toContain("Nothing was deleted.");
    expect(names(a)).toEqual(["EMCP_A.c", "EMCP_B.c"]);
    expect(readFileSync(join(outside, "EMCP_X.c"), "utf-8")).toBe("sentinel");
  });

  it("N4: a handler folder swapped for a junction between two deletes leaves the target alone", async () => {
    const a = addon("A");
    writeFileSync(join(outside, "EMCP_B.c"), "sentinel B");
    let dels = 0;
    const tried: string[] = [];
    at((c) => {
      if (c.op !== "del" || ++dels !== 2) return;
      try {
        renameSync(join(a, H), join(root, "moved"));
        tried.push("renamed");
      } catch {
        tried.push("refused");
      }
    });
    expect((await tools().one(a)).first).toBe("**Cleanup Complete**");
    expect(tried).toEqual(["refused"]);
    expect(readFileSync(join(outside, "EMCP_B.c"), "utf-8")).toBe("sentinel B");
  });

  it("H7, V5: a second addon whose hold fails after the first was cleaned is partly done, naming both", async () => {
    const a = addon("A_first");
    const b = addon("B_second");
    let opens = 0;
    at((c) => {
      if (!acting(c) || ++opens !== 2) return;
      renameSync(join(b, H), join(root, "moved"));
      mkdirSync(join(b, H));
    });
    const r = await tools().all();
    expect([r.first, r.isError], r.text).toEqual(["**Cleanup partly done**", true]);
    expect(r.text).toContain(`- \`${a}\`: EMCP_A.c, EMCP_B.c`);
    expect(r.text).toContain(`${join(b, H)}: `);
    expect(r.text).not.toContain("Nothing was deleted");
    expect([names(a), readdirSync(join(root, "moved")).sort()]).toEqual([[], ["EMCP_A.c", "EMCP_B.c"]]);
  });

  async function withOpen<T>(file: string, run: () => Promise<T>): Promise<T> {
    const fd = openSync(file, "r");
    try {
      return await run();
    } finally {
      closeSync(fd);
    }
  }

  it("V5, Q5: a first file that another program has open is refused, nothing deleted", async () => {
    const a = addon("A");
    const r = await withOpen(join(a, H, "EMCP_A.c"), () => tools().one(a));
    expect([r.first, r.isError]).toEqual(["**Cleanup refused**", true]);
    expect(r.text).toContain("another program has it open");
    expect(r.text).toContain("Nothing was deleted.");
    expect(names(a)).toEqual(["EMCP_A.c", "EMCP_B.c"]);
  });

  it.each(["one", "remove"] as const)("V5: a second file that fails after the first went is partly done (%s)", async (call) => {
    const a = addon("A", { files: ["EMCP_A.c", "EMCP_B.c", "EMCP_C.c"] });
    const r = await withOpen(join(a, H, "EMCP_B.c"), () => tools()[call](a));
    expect([r.first, r.isError]).toEqual(["**Cleanup partly done**", true]);
    expect(r.text).toContain(`- \`${a}\`: EMCP_A.c`);
    expect(r.text).toContain(`${join(a, H, "EMCP_B.c")}: another program has it open`);
    expect(r.text).toContain(`Not tried:\n- ${join(a, H, "EMCP_C.c")}`);
    expect(names(a)).toEqual(["EMCP_B.c", "EMCP_C.c"]);
  });

  it("V5, Q5: a lost acknowledgment after the act is outcome unknown, naming the entry and what was confirmed", async () => {
    const a = addon("A", { files: ["EMCP_A.c", "EMCP_B.c", "EMCP_C.c"] });
    let dels = 0;
    heldSeam.lose = (c) => c.op === "del" && ++dels === 2;
    const r = await tools().one(a);
    expect([r.first, r.isError], r.text).toEqual(["**Cleanup outcome unknown**", true]);
    expect(r.text).toContain(`${join(a, H, "EMCP_B.c")}: `);
    expect(r.text).toContain(`- \`${a}\`: EMCP_A.c`);
    expect(r.text).not.toContain("Nothing was deleted");
    expect(names(a)).toEqual(["EMCP_C.c"]);
    expect(dels).toBe(2);
  });

  it("V5: no handlers is a plain no-op, not an error", async () => {
    const a = addon("A", { files: [] });
    const t = tools();
    for (const r of [await t.one(a), await t.remove(a)]) expect([r.first, r.isError]).toEqual(["**No Cleanup Needed**", false]);
    expect((await t.all()).first).toBe("**Nothing to clean**");
  });
});

function convert(dir: string, target = ""): string {
  const script = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using Microsoft.Win32.SafeHandles;
public static class T {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern SafeFileHandle CreateFileW(string p, uint a, uint s, IntPtr sec, uint d, uint f, IntPtr t);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool DeviceIoControl(SafeFileHandle h, uint code, byte[] i, int il, byte[] o, int ol, out int ret, IntPtr ov);
  public static string Set(string dir, byte[] data) {
    using (SafeFileHandle h = CreateFileW(dir, 0x100, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
      if (h.IsInvalid) return "open " + Marshal.GetLastWin32Error();
      int n;
      return DeviceIoControl(h, 0x900A4, data, data.Length, null, 0, out n, IntPtr.Zero) ? "converted" : "error " + Marshal.GetLastWin32Error();
    }
  }
}
'@
$sub = [Text.Encoding]::Unicode.GetBytes("\??\$env:EMCP_TARGET")
$print = [Text.Encoding]::Unicode.GetBytes([string]$env:EMCP_TARGET)
$m = New-Object IO.MemoryStream
$w = New-Object IO.BinaryWriter $m
$w.Write([uint32]2684354563); $w.Write([uint16](12 + $sub.Length + $print.Length)); $w.Write([uint16]0)
$w.Write([uint16]0); $w.Write([uint16]$sub.Length); $w.Write([uint16]($sub.Length + 2)); $w.Write([uint16]$print.Length)
$w.Write([byte[]]$sub); $w.Write([uint16]0); $w.Write([byte[]]$print); $w.Write([uint16]0)
$data = $m.ToArray()
if (-not $env:EMCP_TARGET) { $data = [byte[]](@(0x42, 0, 0, 0, 4, 0, 0, 0) + [guid]::NewGuid().ToByteArray() + @(1, 2, 3, 4)) }
[Console]::Out.Write([T]::Set($env:EMCP_DIR, $data))`;
  return execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
    encoding: "utf-8", windowsHide: true, env: { ...process.env, EMCP_DIR: dir, EMCP_TARGET: target }, stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

describe.runIf(win)("Q4: a held folder cannot be redirected in place", () => {
  it("a reparse tag that does not redirect refuses the hold, the cleanup and the list", async () => {
    const a = addon("A", { files: [] });
    mkdirSync(join(a, H), { recursive: true });
    expect(convert(join(a, H))).toBe("converted");
    const refused = await hold(join(a, H)).then(async (h) => (await h?.release(), "held"), (e: Error) => e.message);
    expect(refused).toBe(`${join(a, H)} is a junction, link or other reparse point`);
    const t = tools();
    for (const r of [await t.one(a), await t.list()]) refusedNaming(r, join(a, H));
    rmdirSync(join(a, H));
  });

  it("an empty held folder with its pin file cannot be turned into a junction; without a hold it can (control)", async () => {
    const dir = join(root, "empty");
    mkdirSync(dir);
    const held = (await hold(dir, { pin: true }))!;
    try {
      expect(convert(dir, outside)).toBe("error 145");
    } finally {
      await held.release();
    }
    expect(readdirSync(dir)).toEqual([]);
    expect(convert(dir, outside)).toBe("converted");
    expect(lstatSync(dir).isSymbolicLink()).toBe(true);
    rmdirSync(dir);
    expect(sentinel()).toEqual(UNTOUCHED);
  });

  it("a folder turned into a junction between the hold and the first write gets nothing written in it or through it", async () => {
    const a = addon("A", { files: [] });
    mkdirSync(join(a, H), { recursive: true });
    let converted = "";
    at((c) => {
      if (c.op === "open" && c.pin && String(c.path).endsWith("EnfusionMCP")) c.pin = false;
      if (c.op === "put" && !converted) converted = convert(join(a, H), outside);
    });
    await expect(tools().autoInstall(a)).rejects.toThrow(/temporary file could not be created in .*Windows error 1921/);
    expect(converted).toBe("converted");
    expect(sentinel()).toEqual(UNTOUCHED);
    rmdirSync(join(a, H));
  });
});

const g = (dir: string, ...a: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=", ...a], { encoding: "utf-8" });
const hasGit = spawnSync("git", ["--version"]).status === 0;

function repo(name: string, o: { guid?: string } = {}) {
  const dir = addon(name, { files: [], ...o });
  g(dir, "init", "-q");
  g(dir, "add", "-A");
  g(dir, "commit", "-q", "--no-verify", "-m", "init");
  mkdirSync(join(dir, ".git", "info"), { recursive: true });
  writeFileSync(join(dir, ".git", "info", "exclude"), "# mine\n*.tmp\n");
  return dir;
}
const excludeOf = (dir: string) => readFileSync(join(dir, ".git", "info", "exclude"), "utf-8");

describe.skipIf(!hasGit)("install checks every destination before its first write", () => {
  it.each([undefined, "W1"])("H8, V7: lane %j, a linked handler folder refuses both install routes with nothing written", async (lane) => {
    const a = repo("A");
    mkdirSync(join(a, "Scripts", "WorkbenchGame"), { recursive: true });
    symlinkSync(outside, join(a, H), "junction");
    const before = [snapshot(a), excludeOf(a)];
    const t = tools({ lane });
    const r = await t.install(a);
    expect(r.isError).toBe(true);
    expect(r.text).toContain(`${join(a, H)} is a junction, link or other reparse point`);
    await expect(t.autoInstall(a)).rejects.toThrow(/is a junction, link or other reparse point/);
    expect([snapshot(a), excludeOf(a)]).toEqual(before);
    expect(sentinel()).toEqual(UNTOUCHED);
    expect(mutations()).toEqual([]);
  });

  it.each(["a hard linked exclude", "a linked info folder"])("V7, Q7: %s refuses with nothing written", async (what) => {
    const a = repo("A");
    const info = join(a, ".git", "info");
    if (what === "a hard linked exclude") linkSync(join(info, "exclude"), join(outside, "second-name"));
    else {
      renameSync(info, join(outside, "info"));
      symlinkSync(join(outside, "info"), info, "junction");
    }
    const before = [snapshot(a), excludeOf(a)];
    const t = tools();
    for (const act of [async () => (await t.install(a)).text, () => t.autoInstall(a).then(String, (e: Error) => e.message)]) {
      expect(await act()).toMatch(/second hard link|junction or link|junction, link or other reparse point/);
    }
    expect([snapshot(a), excludeOf(a)]).toEqual(before);
    expect(mutations()).toEqual([]);
  });

  it("Q7: a gitdir pointer that does not point back is refused with nothing written", async () => {
    const other = repo("Other");
    const a = addon("A", { files: [] });
    writeFileSync(join(a, ".git"), `gitdir: ${join(other, ".git").replaceAll("\\", "/")}\n`);
    const before = [excludeOf(other), snapshot(a)];
    const r = await tools().install(a);
    expect(r.isError).toBe(true);
    expect(r.text).toContain("does not point back to it");
    expect([excludeOf(other), snapshot(a)]).toEqual(before);
    expect(mutations()).toEqual([]);
  });

  it("Q7: a missing exclude is created; the line is added once; a repeat install writes nothing", async () => {
    const a = repo("A");
    rmSync(join(a, ".git", "info"), { recursive: true, force: true });
    const t = tools();
    expect((await t.install(a)).isError).toBe(false);
    expect(excludeOf(a)).toBe(`# enfusion-mcp: keep the MCP Workbench handler scripts out of commits\n${EXCLUDE_LINE}\n`);
    expect(names(a)).toEqual(BUNDLED);
    sent = [];
    const again = await t.install(a);
    expect([again.isError, mutations()]).toEqual([false, []]);
    expect(excludeOf(a).split(EXCLUDE_LINE)).toHaveLength(2);
  });

  it("Q7: a postcheck that fails reports the exclude line as written although no handler was copied", async () => {
    const a = repo("A");
    writeFileSync(join(a, ".gitignore"), `!${EXCLUDE_LINE}\n!${EXCLUDE_LINE}*\n`);
    const r = await tools().install(a);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/added .* to .*exclude, but git still does not ignore[\s\S]*Nothing was copied/);
    expect(excludeOf(a)).toContain(EXCLUDE_LINE);
    expect(names(a)).toEqual([]);
  });
});

describe("install writes only what it read, and nothing over a file it did not", () => {
  function staged() {
    const a = addon("A", { files: [] });
    const dir = join(a, H);
    cpSync(bundled, dir, { recursive: true });
    writeFileSync(join(dir, "EMCP_WB_Clipboard.c"), "// old\n");
    rmSync(join(dir, "EMCP_WB_Components.c"));
    writeFileSync(join(dir, "EMCP_Extra.c"), "// extra\n");
    writeFileSync(join(dir, "SYK_Own.c"), "// own\n");
    return { a, dir, before: snapshot(dir) };
  }
  const bytes = (f: string) => readFileSync(join(bundled, f), "utf-8");

  it.each(["install", "autoInstall"] as const)("Q6: %s adds the missing and replaces the stale one, leaving no temp or backup", async (route) => {
    const s = staged();
    await tools()[route](s.a);
    for (const f of ["EMCP_WB_Clipboard.c", "EMCP_WB_Components.c"]) expect(readFileSync(join(s.dir, f), "utf-8")).toBe(bytes(f));
    expect(readdirSync(s.dir).sort()).toEqual([...BUNDLED, "EMCP_Extra.c", "SYK_Own.c"].sort());
    expect(readFileSync(join(s.dir, "SYK_Own.c"), "utf-8")).toBe("// own\n");
  });

  describe.runIf(win)("races", () => {
    const put = (c: Command, name: string) => c.op === "put" && c.name === name;

    it("Q6: a file that appears at a missing name is kept and the install refuses", async () => {
      const s = staged();
      at((c) => {
        if (put(c, "EMCP_WB_Components.c")) writeFileSync(join(s.dir, "EMCP_WB_Components.c"), "// theirs\n");
      });
      const r = await tools().install(s.a);
      expect(r.isError).toBe(true);
      expect(r.text).toContain("another file is at");
      expect(readFileSync(join(s.dir, "EMCP_WB_Components.c"), "utf-8")).toBe("// theirs\n");
      expect(snapshot(s.dir)).toEqual({ ...s.before, "EMCP_WB_Components.c": Buffer.from("// theirs\n").toString("base64") });
    });

    it("Q6: a stale handler replaced by another file after the check is not overwritten", async () => {
      const s = staged();
      at((c) => {
        if (!put(c, "EMCP_WB_Clipboard.c")) return;
        writeFileSync(join(root, "theirs"), "// theirs\n");
        renameSync(join(root, "theirs"), join(s.dir, "EMCP_WB_Clipboard.c"));
      });
      const r = await tools().install(s.a);
      expect(r.isError).toBe(true);
      expect(r.text).toContain("is not the file that was checked; it is kept");
      expect(r.text).toContain("Handler install stopped after 1 file(s) (EMCP_WB_Components.c)");
      expect(readFileSync(join(s.dir, "EMCP_WB_Clipboard.c"), "utf-8")).toBe("// theirs\n");
      expect(readFileSync(join(s.dir, "EMCP_WB_Components.c"), "utf-8")).toBe(bytes("EMCP_WB_Components.c"));
    });

    it("Q3: the launch install takes back what it wrote when a later write fails", async () => {
      const s = staged();
      let fd: number | undefined;
      at((c) => {
        if (put(c, "EMCP_WB_Clipboard.c")) fd = openSync(join(s.dir, "EMCP_WB_Clipboard.c"), "r");
      });
      await expect(tools().autoInstall(s.a)).rejects.toThrow(/stopped after 1 file\(s\)[\s\S]*What this call wrote was taken back/);
      closeSync(fd!);
      expect(snapshot(s.dir)).toEqual(s.before);
    });

    it("Q6: a rollback that fails is reported, never as taken back", async () => {
      const s = staged();
      let fd: number | undefined;
      at(async (c, kill) => {
        if (put(c, "EMCP_WB_Clipboard.c")) fd = openSync(join(s.dir, "EMCP_WB_Clipboard.c"), "r");
        if (c.op === "rollback") await kill();
      });
      const failure = await tools().autoInstall(s.a).catch((e: Error) => e.message);
      closeSync(fd!);
      expect(failure).toContain("Not undone:");
      expect(failure).not.toContain("taken back");
      expect(existsSync(join(s.dir, "EMCP_WB_Components.c"))).toBe(true);
    });

    it("Q10: a lost answer to a write is an unknown outcome", async () => {
      const s = staged();
      heldSeam.lose = (c) => c.op === "put";
      const r = await tools().install(s.a);
      expect(r.isError).toBe(true);
      expect(r.text).toContain("Whether the last write happened is not known");
      expect(r.text).not.toContain("**Handlers installed**");
    });
  });

  it("Q3, Q6: the standalone fallback gets a .gproj only when there is none, and keeps one that is there", async () => {
    const standalone = join(projects, "EnfusionMCP");
    const gproj = join(standalone, "EnfusionMCP.gproj");
    await tools().autoInstall();
    expect(readFileSync(gproj, "utf-8")).toContain("EnfusionMCP");
    writeFileSync(gproj, "mine");
    rmSync(join(standalone, H, "EMCP_WB_Ping.c"));
    await tools().autoInstall();
    expect(readFileSync(gproj, "utf-8")).toBe("mine");
    expect(names(standalone)).toEqual(BUNDLED);
  });

  it.runIf(win)("Q3: a .gproj that appears during the fallback install is kept, and the handlers are taken back", async () => {
    const standalone = join(projects, "EnfusionMCP");
    const gproj = join(standalone, "EnfusionMCP.gproj");
    at((c) => {
      if (c.op === "put" && c.name === "EnfusionMCP.gproj") writeFileSync(gproj, "theirs");
    });
    await expect(tools().autoInstall()).rejects.toThrow(/another file is at[\s\S]*taken back/);
    expect(readFileSync(gproj, "utf-8")).toBe("theirs");
    expect(names(standalone)).toEqual([]);
  });
});

async function appearing(dir: string, run: () => Promise<unknown>): Promise<string[]> {
  const seen: string[] = [];
  const watcher = watch(dir, { recursive: true }, (_event, name) => void seen.push(String(name)));
  try {
    await run();
    await new Promise((r) => setTimeout(r, 300));
  } finally {
    watcher.close();
  }
  return seen;
}

describe.runIf(win)("F1: nothing is made through a folder turned into a junction before the first create", () => {
  it("control: the watch sees a file that is there only for a moment", async () => {
    const seen = await appearing(outside, async () => {
      writeFileSync(join(outside, "brief"), "x");
      unlinkSync(join(outside, "brief"));
    });
    expect(seen).toContain("brief");
  });

  it.each([
    ["the missing handler folder", ["Scripts", "WorkbenchGame"]],
    ["the pin file in an empty handler folder", ["Scripts", "WorkbenchGame", "EnfusionMCP"]],
  ])("an empty held folder turned into a junction before %s leaves nothing in the target", async (_what, parts) => {
    const a = addon("A", { files: [] });
    const held = join(a, ...parts);
    mkdirSync(held, { recursive: true });
    let converted = "";
    heldSeam.paused = () => {
      converted ||= convert(held, outside);
    };
    let failure = "";
    const seen = await appearing(outside, async () => {
      failure = await tools().autoInstall(a).then(String, (e: Error) => e.message);
    });
    expect(converted).toBe("converted");
    expect(seen).toEqual([]);
    expect(sentinel()).toEqual(UNTOUCHED);
    expect(failure).toMatch(/Windows error 1921/);
    rmdirSync(held);
  });
});

describe.runIf(win)("F2: a stale handler is replaced only while it is the file whose bytes were compared", () => {
  it.each(["install", "autoInstall"] as const)("%s keeps a file substituted after the comparison", async (route) => {
    const a = addon("A", { files: [] });
    const dir = join(a, H);
    cpSync(bundled, dir, { recursive: true });
    const stale = join(dir, "EMCP_WB_Clipboard.c");
    writeFileSync(stale, "// old\n");
    at((c) => {
      if (c.op !== "open" || !c.create) return;
      writeFileSync(join(root, "theirs"), "// theirs\n");
      renameSync(join(root, "theirs"), stale);
    });
    const failure = route === "install" ? (await tools().install(a)).text : await tools().autoInstall(a).then(String, (e: Error) => e.message);
    expect(failure).toContain("is not the file that was checked; it is kept");
    expect(readFileSync(stale, "utf-8")).toBe("// theirs\n");
    expect(readdirSync(dir).sort()).toEqual(BUNDLED);
  });
});

describe.runIf(win && hasGit)("F3: the exclude that was proven is the one appended to", () => {
  function worktree() {
    const main = repo("Main");
    const wt = join(projects, "Tree");
    g(main, "worktree", "add", "-q", "--detach", wt);
    return { main, wt };
  }

  it.each(["install", "autoInstall"] as const)("%s appends nothing to another repo when the gitdir pointer changes after the check", async (route) => {
    const { main, wt } = worktree();
    const other = repo("Other");
    const before = excludeOf(other);
    let changed = false;
    at((c) => {
      if (c.op !== "look" || c.name !== "exclude" || changed) return;
      changed = true;
      rmSync(join(wt, ".git"));
      writeFileSync(join(wt, ".git"), `gitdir: ${join(other, ".git").replaceAll("\\", "/")}\n`);
    });
    const failure = route === "install" ? (await tools().install(wt)).text : await tools().autoInstall(wt).then(String, (e: Error) => e.message);
    expect(changed).toBe(true);
    expect(excludeOf(other)).toBe(before);
    expect(excludeOf(main)).toContain(EXCLUDE_LINE);
    expect(failure).toContain(`added ${EXCLUDE_LINE} to ${join(main, ".git", "info", "exclude")}, but git still does not ignore`);
    expect(names(wt)).toEqual([]);
  });

  it.each(["install", "autoInstall"] as const)("%s refuses a worktree whose commondir names a repo that does not hold it", async (route) => {
    const { main, wt } = worktree();
    const other = repo("Other");
    const before = [excludeOf(other), excludeOf(main)];
    writeFileSync(join(main, ".git", "worktrees", "Tree", "commondir"), `${join(other, ".git").replaceAll("\\", "/")}\n`);
    const failure = route === "install" ? (await tools().install(wt)).text : await tools().autoInstall(wt).then(String, (e: Error) => e.message);
    expect(failure).toContain("does not hold it as one of its worktrees");
    expect([excludeOf(other), excludeOf(main)]).toEqual(before);
    expect(names(wt)).toEqual([]);
  });

  it("a worktree its own repo holds gets the line in that repo's exclude", async () => {
    const { main, wt } = worktree();
    const r = await tools().install(wt);
    expect(r.isError, r.text).toBe(false);
    expect(excludeOf(main)).toContain(EXCLUDE_LINE);
    expect(names(wt)).toEqual(BUNDLED);
  });

  it("a line another writer added is reported as already there, not as added", async () => {
    const a = repo("A");
    at((c) => {
      if (c.op === "append") appendFileSync(join(a, ".git", "info", "exclude"), `${EXCLUDE_LINE}\n`);
    });
    const r = await tools().install(a);
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toContain(`${EXCLUDE_LINE} is already in`);
    expect(r.text).not.toContain("Added ");
    expect(excludeOf(a).split(EXCLUDE_LINE)).toHaveLength(2);
  });

  it("a lost answer to the append is unknown, not a failure to write", async () => {
    const a = repo("A");
    heldSeam.lose = (c) => c.op === "append";
    const r = await tools().install(a);
    expect(r.isError).toBe(true);
    expect(r.text).toContain(`whether the line ${EXCLUDE_LINE} was added`);
    expect(r.text).toContain("is not known");
    expect(r.text).not.toContain("could not write");
    expect(names(a)).toEqual([]);
  });

  it("an exclude that appears where there was none is left as it is", async () => {
    const a = repo("A");
    const exclude = join(a, ".git", "info", "exclude");
    rmSync(exclude);
    at((c) => {
      if (c.op === "append") writeFileSync(exclude, "theirs\n");
    });
    const r = await tools().install(a);
    expect(r.text).toContain("appeared after it was checked");
    expect(readFileSync(exclude, "utf-8")).toBe("theirs\n");
    expect(names(a)).toEqual([]);
  });
});

describe.runIf(win)("the holder's own checks", () => {
  it("F8: it removes only a handler name, and only with the identity of that file", async () => {
    const a = addon("A", { files: ["EMCP_A.c", "EMCP_B.c", "EMCP_notes.txt", "SYK_Own.c"] });
    const held = (await hold(join(a, H)))!;
    try {
      const id = async (name: string) => ((await held.look(name)) as { id: string }).id;
      for (const name of ["SYK_Own.c", "EMCP_notes.txt"]) await expect(held.del(name, await id(name))).rejects.toThrow("it is not a handler file name");
      await expect(held.del("EMCP_A.c", "")).rejects.toThrow("no identity was given for it");
      await expect(held.del("EMCP_A.c", await id("EMCP_B.c"))).rejects.toThrow("it is not the file that was checked");
      expect(await id("EMCP_A.c")).toMatch(/^[0-9a-f]+:[0-9a-f]{32}$/);
      expect(held.id.split(",")).toHaveLength(join(a, H).split("\\").length);
    } finally {
      await held.release();
    }
    expect(names(a)).toEqual(["EMCP_A.c", "EMCP_B.c", "EMCP_notes.txt", "SYK_Own.c"]);
  });

  it("a file that someone has open is not touched: a touch only runs on a file held without sharing", async () => {
    const dir = join(root, "touch");
    mkdirSync(dir);
    const file = join(dir, "store.offsets");
    writeFileSync(file, "x");
    const old = new Date(Date.now() - 10 * 86_400_000);
    utimesSync(file, old, old);
    const times = () => [statSync(file).mtimeMs, statSync(file).atimeMs];
    const before = times();
    const held = (await hold(dir))!;
    try {
      const fd = openSync(file, "r");
      try {
        expect(await held.touch("store.offsets")).toBe(false);
      } finally {
        closeSync(fd);
      }
      expect(times()).toEqual(before);
      expect(await held.touch("store.offsets")).toBe(true);
      expect(statSync(file).mtimeMs).toBeGreaterThan(before[0]);
    } finally {
      await held.release();
    }
  });

  it("F1: a folder above the target that is not the one seen before refuses at its own level", async () => {
    const a = addon("A");
    const first = (await hold(join(a, H)))!;
    const seen = first.id;
    await first.release();
    renameSync(join(a, H), join(root, "moved"));
    rmSync(join(a, "Scripts", "WorkbenchGame"), { recursive: true });
    mkdirSync(join(a, "Scripts", "WorkbenchGame"));
    renameSync(join(root, "moved"), join(a, H));
    await expect(hold(join(a, H), { expect: seen })).rejects.toThrow(`${join(a, "Scripts", "WorkbenchGame")} is not the folder that was checked`);
  });

  it("F11: a junction at Scripts is refused by that level's own check", async () => {
    const a = addon("A");
    const { link } = junctionAt(a, "Scripts");
    const answer = await hold(join(a, H)).then(async (h) => (await h?.release(), h ? "held" : "missing"), (e: Error) => e.message);
    expect(answer).toBe(`${link} is a junction, link or other reparse point`);
  });

  it("F11: a hold that ends at a junction named Scripts is refused", async () => {
    const a = addon("A");
    const { link } = junctionAt(a, "Scripts");
    const answer = await hold(link).then(async (h) => (await h?.release(), h ? "held" : "missing"), (e: Error) => e.message);
    expect(answer).toBe(`${link} is a junction, link or other reparse point`);
  });

  it.each(["refused", "missing"])("F10: after an open that is %s, a helper with nothing held ends by itself", async (what) => {
    const a = addon("A");
    if (what === "refused") junctionAt(a, "Scripts");
    const before = sys.closed;
    const answer = await hold(join(a, what === "refused" ? H : "nowhere")).then(String, () => "refused");
    expect(answer).toBe(what === "refused" ? "refused" : "undefined");
    await vi.waitFor(() => expect(sys.closed).toBeGreaterThan(before), { timeout: 10_000, interval: 100 });
  });
});

describe.runIf(win)("F9: where folders cannot be held, handler files are not written or deleted", () => {
  const platform = process.platform;
  const as = (value: string) => Object.defineProperty(process, "platform", { value, configurable: true });
  afterEach(() => as(platform));

  it("refuses cleanup, remove and both installs, with nothing changed", async () => {
    const a = addon("A");
    const empty = addon("B", { files: [] });
    const before = snapshot(projects);
    const t = tools();
    as("linux");
    for (const r of [await t.one(a), await t.all(), await t.remove(a)]) {
      expect([r.first, r.isError], r.text).toEqual(["**Cleanup refused**", true]);
      expect(r.text).toContain("only written or deleted on Windows");
    }
    for (const dir of [a, empty]) {
      expect((await t.install(dir)).text).toContain("only written or deleted on Windows");
      await expect(t.autoInstall(dir)).rejects.toThrow("only written or deleted on Windows");
    }
    const held = (await hold(join(a, H)))!;
    await expect(held.del("EMCP_A.c", "x")).rejects.toThrow("only written or deleted on Windows");
    await expect(held.put("EMCP_C.c", Buffer.from("x"))).rejects.toThrow("only written or deleted on Windows");
    await expect(held.append("x", "l", "c", "")).rejects.toThrow("only written or deleted on Windows");
    expect(snapshot(projects)).toEqual(before);
  });
});

describe("one route for every handler write and delete", () => {
  const src = fileURLToPath(new URL("../../src/", import.meta.url));
  const sources = () =>
    (readdirSync(src, { recursive: true }) as string[])
      .filter((f) => f.endsWith(".ts"))
      .map((f) => ({ file: f.replaceAll("\\", "/"), text: readFileSync(join(src, f), "utf-8") }));

  it("D-P2: every production caller of the handler mutations is known and makes no file write or delete of its own", () => {
    const all = sources();
    const callers = all.filter((s) => /\b(cleanupHandlers|writeHandlers|installHandlerScripts|excludeHandlersFromGit)\b/.test(s.text));
    expect(callers.map((s) => s.file).sort()).toEqual(["tools/wb-launch.ts", "workbench/client.ts"]);
    for (const s of callers) {
      expect(s.text.match(/\b(rm|rmSync|rmdirSync|unlinkSync|renameSync|copyFileSync|cpSync|writeFileSync|appendFileSync|mkdirSync|linkSync|utimesSync)\b\s*[(,}]/g), s.file).toBeNull();
    }
    const acting = all.filter((s) => s.text.includes("utils/held-files.js") && /\.(del|put|append|rollback)\(/.test(s.text));
    expect(acting.map((s) => s.file)).toEqual(["workbench/client.ts"]);
  });
});
