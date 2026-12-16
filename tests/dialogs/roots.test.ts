import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Config } from "../../src/config.js";
import { namedFile, writeRootCheck } from "../../src/dialogs/roots.js";

const root = mkdtempSync(join(tmpdir(), "emcp-dgr-"));
process.env.USERPROFILE = process.env.HOME = join(root, "home");
const addon = (dir: string, guid: string) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "addon.gproj"), `GameProject {\n GUID "${guid}"\n}\n`);
};
const put = (...parts: string[]) => {
  const f = join(...parts);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, "x");
  return f;
};
const projects = join(root, "projects");
const testAddon = join(root, "addons", "ExampleAddon");
const dotted = join(root, "Test Addons", "v1.20");
const protectedAddon = join(root, "addons", "Guarded");
const game = join(root, "game");
mkdirSync(projects);
mkdirSync(game);
addon(testAddon, "5555666677778888");
addon(dotted, "9999AAAABBBBCCCC");
addon(protectedAddon, "AAAABBBBCCCCDDDD");
mkdirSync(join(game, "addons", "data", "x"), { recursive: true });

const inside = put(testAddon, "Assets", "x.fbx");
const insideRoot = put(testAddon, "x.fbx");
const insideAnim = put(testAddon, "Anim", "y.fbx");
const insideDotted = put(dotted, "Assets", "x.fbx");
const loose = put(root, "loose", "x.fbx");
const config = { projectPath: projects, gamePath: game, workbenchPath: join(root, "tools"), protectedAddons: ["AAAABBBBCCCCDDDD"] } as Config;
const check = writeRootCheck(config);
const text = (...files: string[]) => `Register ${files.join(" and ")} as a model or as an animation?`;
const problem = (t: string) => (namedFile(t) as { problem?: string }).problem;
const windows = process.platform === "win32";
const promptPath = (file: string) => windows ? file : `C:${file.replace(/\//g, "\\")}`;
const first = promptPath(insideRoot);

describe("namedFile (reads no file system)", () => {
  it("takes the one drive path, with spaces, either slash and no trailing prose", () => {
    expect(namedFile("Register C:\\Work Files\\a b\\x.fbx as a model.")).toEqual({ path: "C:\\Work Files\\a b\\x.fbx" });
    expect(namedFile("C:/test/one.fbx, as a model")).toEqual({ path: "C:/test/one.fbx" });
    expect(namedFile("C:\\a\\x.fbx\nas a model or an animation")).toEqual({ path: "C:\\a\\x.fbx" });
  });

  it("a period, comma, bracket, quote or question mark after the file ends it; a file at the very end of the text counts", () => {
    for (const after of [".", ",", ";", "!", "?", ")", "]", "'", '"', "", " and more"]) {
      expect(namedFile(`Register C:\\ok\\addon\\x.fbx${after}`), after).toEqual({ path: "C:\\ok\\addon\\x.fbx" });
    }
    expect(namedFile("C:\\a\\my model.v2.fbx")).toEqual({ problem: expect.stringContaining("more than one file name ending") });
  });

  it("a folder name with spaces and dots is read whole when the dot is not followed by white space", () => {
    expect(namedFile("Register C:\\Test Addons\\v1.20\\x.fbx as a model?")).toEqual({ path: "C:\\Test Addons\\v1.20\\x.fbx" });
    expect(namedFile("Register C:\\Test Addons\\a.b\\x.fbx")).toEqual({ path: "C:\\Test Addons\\a.b\\x.fbx" });
    expect(problem("Register C:\\Test Addons\\v1.20 final\\x.fbx as a model?")).toContain("more than one file name ending");
  });

  it("every review text so far is refused", () => {
    const refused: [string, string][] = [
      ["Register C:\\ok\\addon\\ok.fbx and Assets\\b.fbx?", "more than one file name ending"],
      ["Register C:\\ok\\addon\\ok.fbx and ..\\..\\elsewhere\\b.fbx?", "more than one file name ending"],
      ["Register C:\\ok\\addon\\ok.fbx and ..\\..\\elsewhere\\b", "backslash outside"],
      ["Register C:\\ok\\addon\\ok.fbx and ~\\b.fbx", "more than one file name ending"],
      ["Register C:\\ok\\addon\\ok.fbx ,\\Bad\\b.fbx", "more than one file name ending"],
      ["Register C:\\ok\\addon\\ok.fbx and m.3ds", "more than one file name ending"],
      ["Register C:\\ok\\addon\\x.fbx and D:\\Game\\y.fbx.", "more than one drive"],
      ["Register C:\\ok\\addon\\x.fbx and $MyAddon:Assets/y.fbx", "$name:"],
      ["Register $MyAddon:Assets/y.fbx and C:\\ok\\addon\\x.fbx", "$name:"],
      ["Register C:\\ok\\addon\\x.fbx and y.fbx.", "more than one file name ending"],
      ["Register C:\\Test Addons\\v1.20 final\\x.fbx", "more than one file name ending"],
    ];
    for (const [t, why] of refused) expect(problem(t), t).toContain(why);
  });

  it("a second path in an Edit or Document field next to a good one is refused", () => {
    expect(problem(`${text("C:\\ok\\addon\\x.fbx")}\nD:\\Elsewhere\\y.fbx`)).toContain("more than one drive");
    expect(problem(`${text("C:\\ok\\addon\\x.fbx")}\n\\\\srv\\share\\y`)).toContain("two backslashes");
    expect(problem(`${text("C:\\ok\\addon\\x.fbx")}\nAssets\\y`)).toContain("backslash outside");
    expect(namedFile(`${text("C:\\ok\\addon\\x.fbx")}\nName`)).toEqual({ path: "C:\\ok\\addon\\x.fbx" });
  });

  it("a share, device, rooted, relative or addon form is refused", () => {
    for (const t of ["Register \\\\srv\\share\\x.fbx", "Register \\\\?\\C:\\a\\x.fbx", "Register \\\\.\\PhysicalDrive0", "Register \\Assets\\x.fbx", "Register Assets/Models/x.fbx as a model?", "Register x.fbx", "Register $MyAddon:Assets/y.fbx"]) {
      expect(problem(t), t).toBeDefined();
    }
    expect(problem("Register \\\\?\\C:\\a\\x.fbx")).toContain("two backslashes");
    expect(problem("Register \\?\\C:\\a\\x.fbx")).toContain("backslash outside");
  });

  it("two backslashes in a row anywhere deny, inside the path too", () => {
    expect(problem("Register C:\\a\\\\b\\x.fbx")).toContain("two backslashes");
    expect(problem("Register C:\\a\\x.fbx \\\\")).toContain("two backslashes");
    expect(problem("\\\\\nRegister C:\\a\\x.fbx")).toContain("two backslashes");
  });

  it("a slash outside the one path denies like a backslash (Y2)", () => {
    for (const t of ["Register C:/a/ok.fbx./../../outside/b.fbx", "Register C:\\a\\ok.fbx and /b", "Register C:\\a\\ok.fbx and and/or", "and/or Register C:\\a\\ok.fbx"]) {
      expect(problem(t), t).toBeDefined();
    }
    expect(problem("Register C:/a/ok.fbx./../../outside/b.fbx")).toContain("more than one file name ending");
    expect(problem("Register C:\\a\\ok.fbx and /b")).toContain("slash or backslash outside");
    expect(namedFile("Register C:/a/b/ok.fbx.")).toEqual({ path: "C:/a/b/ok.fbx" });
  });

  it("any character that is no letter, digit or underscore ends a file name, so a second one is counted (Y2)", () => {
    const second: [string, string][] = [["ok.fbx and b.fbx>", ">"], ["ok.fbx and b.fbx-", "-"], ["ok.fbx and b.fbx...", "..."], ["ok.fbx and b.fbx\u201d", "curly quote"], ["ok.fbx and b.fbx\u200b", "U+200B"], ["ok.fbx and b.fbx\u3002", "CJK full stop"], ["ok.fbx and b.fbx\u3001", "CJK comma"], ["ok.fbx and b.fbx\u00a0", "NBSP"]];
    for (const [rest, why] of second) expect(problem(`Register C:\\a\\${rest}`), why).toContain("more than one file name ending");
    for (const after of [">", "-", "...", "\u201d", "\u200b", "\u3002", "\u00a0"]) expect(namedFile(`Register C:\\a\\ok.fbx${after}`), after).toEqual({ path: "C:\\a\\ok.fbx" });
    expect(problem("Register C:\\a\\ok.fbx_old")).toContain("no file name ending");
    expect(problem("Register C:\\a\\ok.fbxabcdefg")).toContain("no file name ending");
  });

  it("a colon after a file end counts as a file end like any other character (Y4), and a colon anywhere after the file end denies (C4)", () => {
    expect(problem("Register C:\\a\\ok.fbx and D:x.fbx:s")).toContain("more than one file name ending");
    expect(problem("Register C:\\a\\ok.fbx and x.fbx:s")).toContain("more than one file name ending");
    expect(problem("Register C:\\a\\ok.fbx: as a model?")).toContain("colon after the file name");
  });

  it("a stream name, a second colon and a character Windows forbids are refused", () => {
    expect(problem("Register C:\\a\\x.fbx:stream as a model?")).toContain("alternate data stream");
    for (const bad of ["C:\\a\\b:c\\x.fbx", "C:\\a\\b<c\\x.fbx", "C:\\a\\b>c\\x.fbx", 'C:\\a\\b"c\\x.fbx', "C:\\a\\b|c\\x.fbx", "C:\\a\\b*c\\x.fbx", "C:\\a\\b?c\\x.fbx", "C:\\a\\b\nc\\x.fbx"]) {
      expect(problem(`Register ${bad}`), JSON.stringify(bad)).toContain("forbids");
    }
  });

  it("no drive start, no file end, a file end before the drive, and a text over 20,000 characters are refused", () => {
    expect(problem("Register it as a model?")).toContain("no absolute file path");
    expect(problem("Register C:\\a\\folder as a model")).toContain("no file name ending");
    expect(problem("Register C:\\")).toContain("no file name ending");
    expect(problem("Register x.fbx at C:\\a\\folder")).toContain("before the drive path start");
    expect(problem("")).toContain("no absolute file path");
    expect(problem(`C:\\a\\x.fbx ${"y ".repeat(10_000)}`)).toContain("over 20,000 characters");
  });
});

const canLinkFiles = (() => {
  const probe = join(root, "probe-link");
  try {
    symlinkSync(loose, probe, "file");
    rmSync(probe);
    return true;
  } catch {
    return false;
  }
})();

describe("writeRootCheck", () => {
  it.runIf(windows)("L8: refuses an in-root directory named model.fbx and a junction to a folder: neither is a regular file", () => {
    const dir = join(testAddon, "Assets", "model.fbx");
    mkdirSync(dir, { recursive: true });
    const junction = join(testAddon, "Assets", "link.fbx");
    symlinkSync(dir, junction, "junction");
    for (const path of [dir, junction]) expect(check(text(path)), path).toMatchObject({ ok: false, why: expect.stringContaining("is not a regular file") });
  });

  it.runIf(windows && canLinkFiles)("L8: refuses a symbolic link inside the root to a file inside", () => {
    const link = join(testAddon, "Assets", "alias.fbx");
    symlinkSync(inside, link, "file");
    expect(check(text(link))).toMatchObject({ ok: false, why: expect.stringContaining("is not a regular file") });
  });

  it.runIf(windows)("accepts an existing file inside a test addon", () => {
    expect(check(text(inside))).toEqual({ ok: true });
    expect(check(text(insideRoot))).toEqual({ ok: true });
    expect(check(`Register ${insideAnim}.`)).toEqual({ ok: true });
  });

  it.runIf(windows)("accepts a file whose folder name has spaces and dots", () => {
    expect(check(text(insideDotted))).toEqual({ ok: true });
  });

  const wording = (path: string) => `File ${path} is ambiguous. Do you want to register it as a model or as an animation?`;
  it("I12: parses the real prompt wording (Workbench 1.9.0.42, forward slashes, ' is ambiguous', no colon after the file)", () => {
    expect(namedFile(wording("C:/Example Projects/ExampleAddon/Assets/Scratch/probe.fbx"))).toEqual({ path: "C:/Example Projects/ExampleAddon/Assets/Scratch/probe.fbx" });
  });

  it.runIf(windows)("I12: forward slashes reach an inside file and refuse an outside file", () => {
    expect(check(wording(inside.replace(/\\/g, "/")))).toEqual({ ok: true });
    expect(check(wording(loose.replace(/\\/g, "/")))).toMatchObject({ ok: false, why: expect.stringContaining("no .gproj above it") });
  });

  it.runIf(windows)("refuses a file that does not exist, inside the addon too, and says so", () => {
    const r = check(text(join(testAddon, "Assets", "missing.fbx")));
    expect(r).toMatchObject({ ok: false, why: expect.stringContaining("does not exist") });
  });

  it.runIf(windows)("refuses an existing file outside any addon", () => {
    const r = check(text(loose));
    expect(r).toMatchObject({ ok: false });
    expect(JSON.stringify(r)).toContain("no .gproj above it");
  });

  it("refuses two files, even when both are inside", () => {
    expect(check(text(first, promptPath(insideAnim)))).toMatchObject({ ok: false, why: expect.stringContaining("more than one drive") });
    expect(check(text(first, promptPath(loose)))).toMatchObject({ ok: false, why: expect.stringContaining("more than one drive") });
  });

  it("refuses an inside file mixed with an $addon: path, a relative name or a rooted path", () => {
    expect(check(`Register ${first} and $MyAddon:Assets/y.fbx`)).toMatchObject({ ok: false, why: expect.stringContaining("$name:") });
    expect(check(`Register ${first} and y.fbx.`)).toMatchObject({ ok: false, why: expect.stringContaining("more than one file name ending") });
    expect(check(`Register ${first} and ..\\..\\elsewhere\\b.fbx?`)).toMatchObject({ ok: false });
    expect(check(`Register ${first} and ~\\b.fbx`)).toMatchObject({ ok: false });
    expect(check(`Register ${first} ,\\Bad\\b.fbx`)).toMatchObject({ ok: false });
    expect(check(`Register ${first} and m.3ds`)).toMatchObject({ ok: false });
    expect(check(`Register ${first} and ${promptPath(loose)}`)).toMatchObject({ ok: false });
  });

  it("refuses an inside file followed by a path that climbs out, a second relative file, a doubled backslash or a stream (Y2, Y4, Y5)", () => {
    expect(check(`Register ${first}./../../outside/b.fbx`)).toMatchObject({ ok: false, why: expect.stringContaining("more than one file name ending") });
    for (const after of [" and b.fbx>", " and b.fbx-", " and b.fbx”", " and b.fbx​", " and D:x.fbx:s"]) {
      expect(check(`Register ${first}${after}`), after).toMatchObject({ ok: false, why: expect.stringContaining("more than one file name ending") });
    }
    expect(check(`Register ${first.replace(/Assets|x\.fbx$/, (m) => `\\${m}`)}`)).toMatchObject({ ok: false, why: expect.stringContaining("two backslashes") });
    expect(check(`Register ${first}:stream`)).toMatchObject({ ok: false, why: expect.stringContaining("alternate data stream") });
  });

  it.runIf(windows)("refuses a path that climbs out of the addon with ..", () => {
    expect(check(text(join(testAddon, "Assets", "..", "..", "..", "loose", "x.fbx")))).toMatchObject({ ok: false });
  });

  it.runIf(windows)("refuses a protected addon and a game install", () => {
    const protectedReason = check(text(put(protectedAddon, "x.fbx")));
    expect(protectedReason).toMatchObject({ ok: false });
    expect(JSON.stringify(protectedReason)).toContain("protected");
    addon(join(game, "addons", "data", "x"), "1111222233334444");
    expect(check(text(put(game, "addons", "data", "x", "m.fbx")))).toMatchObject({ ok: false });
  });

  it("refuses a share path and a text with no absolute path", () => {
    expect(check(text("\\\\srv\\share\\x.fbx"))).toMatchObject({ ok: false });
    expect(check("Register Assets/Models/x.fbx as a model?")).toMatchObject({ ok: false, why: expect.stringContaining("no absolute file path") });
    expect(check("Register it as a model?")).toMatchObject({ ok: false, why: expect.stringContaining("no absolute file path") });
  });
});
