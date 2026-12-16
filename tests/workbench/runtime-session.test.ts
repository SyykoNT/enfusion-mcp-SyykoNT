import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, openSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { RuntimeSession, readAllowlist, runtimeCallsEnabled, type AllowEntry, type RuntimeSessionDeps } from "../../src/workbench/runtime-session.js";
import { digest, digestFile, ENTRY, fixture, junction, list, put, redact, refusal, snapshot, type Fixture } from "./runtime-fixture.js";

vi.mock("node:fs", async (orig) => {
  const actual = await orig<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: (path: any, options?: any) => {
      if (String(path).endsWith("unreadable.json")) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return actual.readFileSync(path, options);
    },
  };
});

const entry = (over: Record<string, unknown> = {}) => ({ ...ENTRY, ...over });
const ALLOW = [ENTRY] as AllowEntry[];
const TOKEN = (n: number) => n.toString(16).padStart(32, "0");
const FILE = "<token>.token";
const there = (f: Fixture, token: string) => existsSync(join(f.tokenDir, `${token}.token`));

const hooks: (() => void)[] = [];
let counter = 0;
function session(f: Fixture, deps: Partial<RuntimeSessionDeps> = {}) {
  const server = { server: {} as { onclose?: () => void } };
  const made = new RuntimeSession(server as unknown as McpServer, f.config, {
    profileRoot: () => f.profileRoot,
    newToken: () => TOKEN(0xabc000 + ++counter),
    ...deps,
  });
  const close = () => server.server.onclose?.();
  hooks.push(close);
  return { s: made, server, close };
}
afterEach(() => {
  for (const close of hooks.splice(0)) close();
  delete process.env.ENFUSION_FORBIDDEN_DIRS;
  delete process.env.ENFUSION_WORKBENCH_PROFILE;
});

describe("the gate", () => {
  it.each([
    [undefined, false], ["", false], ["0", false], ["true", false], ["1x", false], ["01", false], ["1\n", false], ["1", true], [" 1 ", true],
  ])("%j gives %s", (value, on) => {
    const saved = process.env.ENFUSION_RUNTIME_CALLS;
    if (value === undefined) delete process.env.ENFUSION_RUNTIME_CALLS;
    else process.env.ENFUSION_RUNTIME_CALLS = value;
    expect(runtimeCallsEnabled()).toBe(on);
    if (saved === undefined) delete process.env.ENFUSION_RUNTIME_CALLS;
    else process.env.ENFUSION_RUNTIME_CALLS = saved;
  });
});

describe("the allowlist", () => {
  const read = (f: Fixture) => readAllowlist(f.allowFile, f.projects);
  const error = (f: Fixture) => (read(f) as { error: string }).error;

  it("is absent when unset or empty", () => {
    const f = fixture();
    expect(readAllowlist(undefined, f.projects)).toEqual({});
    expect(readAllowlist("", f.projects)).toEqual({});
  });

  it("names the path and cause of a file it cannot use", () => {
    const f = fixture();
    const cases: [string, string][] = [
      [join(f.base, "missing.json"), "not found"],
      [f.projects, "is a folder"],
      [join(f.base, "unreadable.json"), "cannot be read (EACCES)"],
      [join(f.base, "utf8.json"), "is not valid UTF-8"],
      [join(f.base, "json.json"), "is not valid JSON"],
      [join(f.base, "twobom.json"), "is not valid JSON"],
    ];
    put(join(f.base, "unreadable.json"), "[]");
    put(join(f.base, "utf8.json"), Buffer.from([0x5b, 0xff, 0x5d]));
    put(join(f.base, "json.json"), "[");
    put(join(f.base, "twobom.json"), "\uFEFF\uFEFF[]");
    for (const [path, cause] of cases) {
      const got = readAllowlist(path, f.projects) as { error: string };
      expect(got.error).toContain(path);
      expect(got.error).toContain(cause);
    }
  });

  it("accepts a BOM, an empty array and 63 entries", () => {
    const f = fixture();
    f.allow(`\uFEFF${JSON.stringify([ENTRY])}`);
    expect(read(f)).toEqual({ entries: [ENTRY] });
    f.allow([]);
    expect(read(f)).toEqual({ entries: [] });
    f.allow(Array.from({ length: 63 }, (_, i) => entry({ method: `M${i}` })));
    expect((read(f) as { entries: unknown[] }).entries).toHaveLength(63);
  });

  it.each(["{}", '"a"', "null", "5"])("refuses %s as not an array", (text) => {
    const f = fixture();
    f.allow(text);
    expect(read(f)).toEqual({ error: "allowlist must be an array" });
  });

  it.each([
    ["null", null, "not an object"],
    ["a string", "x", "not an object"],
    ["an array", [], "not an object"],
    ["a missing key", { addon: "RT1Addon", componentClass: "A", method: "B" }, 'missing key "returnType"'],
    ["an extra key", entry({ note: "x" }), 'unknown key "note"'],
    ["a __proto__ key", JSON.parse('{"addon":"RT1Addon","componentClass":"A","method":"B","returnType":"int","__proto__":1}'), 'unknown key "__proto__"'],
    ["a number as method", entry({ method: 5 }), '"method" must be a string'],
    ["a bad class", entry({ componentClass: "A B" }), '"componentClass" is not an identifier'],
    ["a bad method", entry({ method: "Bump();" }), '"method" is not an identifier'],
    ["a bad return type", entry({ returnType: "long" }), '"returnType" must be one of'],
    ["addon a/b", entry({ addon: "a/b" }), '"addon" must be one folder name'],
    ["addon a\\b", entry({ addon: "a\\b" }), '"addon" must be one folder name'],
    ["addon ..", entry({ addon: ".." }), '"addon" must be one folder name'],
    ["addon .", entry({ addon: "." }), '"addon" must be one folder name'],
    ["addon C:x", entry({ addon: "C:x" }), '"addon" must be one folder name'],
    ["an empty addon", entry({ addon: "" }), '"addon" must be one folder name'],
    ["a repeated pair", entry({ returnType: "void" }), "repeats RT1_TestComponent.Bump"],
  ])("refuses %s, naming the entry", (_name, bad, why) => {
    const f = fixture();
    f.allow([ENTRY, bad, null]);
    expect(error(f)).toContain(`entry 1: ${why}`);
  });

  it("refuses 64 entries, naming the first over the limit", () => {
    const f = fixture();
    f.allow(Array.from({ length: 64 }, (_, i) => entry({ method: `M${i}` })));
    expect(error(f)).toContain("entry 63: more than 63 entries");
  });

  const backed = (make: (addon: string, f: Fixture) => void) => {
    const f = fixture();
    const addon = join(f.projects, "A");
    make(addon, f);
    f.allow([entry({ addon: "A", componentClass: "T" })]);
    return read(f) as { error?: string };
  };
  const script = (text: string) => (addon: string) => put(join(addon, "Scripts", "Game", "t.c"), text);

  it.each([
    "class T {}",
    "sealed class T : B {}",
    "[Attr(\"// not a comment\")]\r\nclass T\r\n{\r\n}",
    '/* "quote */ class T {}',
    'string s = "/*"; class T {}',
    "// modded\nclass T {}",
  ])("accepts a declaration in %j", (text) => expect(backed(script(text)).error).toBeUndefined());

  it.each([
    ["a line comment", "// class T {}"],
    ["a block comment", "/*\nclass T {}\n*/"],
    ["an unterminated comment", "/* class T {}"],
    ["a string", 'string s = "class T";'],
    ["a string with an escaped quote", 'string s = "\\" class T";'],
    ["modded class", "modded class T {}"],
    ["modded sealed class", "modded /* x */ sealed class T {}"],
    ["a longer name", "class TT {} class T_ {} subclass T {}"],
  ])("refuses a class that only appears in %s", (_name, text) => {
    expect(backed(script(text)).error).toContain("entry 0 (A, T.Bump)");
    expect(backed(script(text)).error).toContain("declares class T");
  });

  it("refuses a missing addon folder and one without Scripts/Game", () => {
    expect(backed(() => {}).error).toContain("entry 0");
    expect(backed((addon) => put(join(addon, "Scripts", "WorkbenchGame", "t.c"), "class T {}")).error).toContain("declares class T");
    expect(backed((addon) => put(join(addon, "Scripts", "Game", "t.txt"), "class T {}")).error).toContain("declares class T");
  });

  it("refuses an addon folder that leads out of the project path, and accepts a link that stays inside", () => {
    const out = backed((addon, f) => {
      script("class T {}")(join(f.base, "outside"));
      junction(join(f.base, "outside"), addon);
    });
    expect(out.error).toContain("leads outside the project path");
    const inside = backed((addon, f) => {
      script("class T {}")(join(f.projects, "Real"));
      junction(join(f.projects, "Real"), addon);
    });
    expect(inside.error).toBeUndefined();
  });

  it.each([["Scripts"], ["Scripts/Game"], ["Scripts/Game/Sub"]])("does not follow a linked %s folder", (at) => {
    const got = backed((addon, f) => {
      const elsewhere = join(f.base, "elsewhere");
      const rest = ["Scripts", "Game", "Sub"].slice(at.split("/").length);
      put(join(elsewhere, ...rest, "t.c"), "class T {}");
      mkdirSync(join(addon, ...at.split("/").slice(0, -1)), { recursive: true });
      junction(elsewhere, join(addon, ...at.split("/")));
    });
    expect(got.error).toContain("declares class T");
  });

  it("does not follow a linked script file", (ctx) => {
    let refused: unknown;
    const got = backed((addon, f) => {
      put(join(f.base, "t.c"), "class T {}");
      mkdirSync(join(addon, "Scripts", "Game"), { recursive: true });
      try {
        symlinkSync(join(f.base, "t.c"), join(addon, "Scripts", "Game", "t.c"), "file");
      } catch (e) {
        refused = e;
      }
    });
    if (refused) ctx.skip(`the OS refuses to make a file link: ${(refused as NodeJS.ErrnoException).code}`);
    expect(got.error).toContain("declares class T");
  });

  it("is read once per session, good or refused", () => {
    const f = fixture();
    process.env.ENFUSION_RUNTIME_ALLOWLIST = f.allowFile;
    const good = session(f).s;
    const first = good.allowlist();
    f.allow("{");
    expect(good.allowlist()).toBe(first);
    const bad = session(f).s;
    expect(bad.allowlist()).toHaveProperty("error");
    f.allow([ENTRY]);
    expect(bad.allowlist()).toHaveProperty("error");
    delete process.env.ENFUSION_RUNTIME_ALLOWLIST;
  });
});

describe("the token file", () => {
  it("writes one token file with the allow lines, and reuses it", async () => {
    const f = fixture();
    const { s } = session(f);
    const token = await s.token(ALLOW);
    expect((await s.token([])) === token).toBe(true);
    expect(list(f.tokenDir)).toEqual([FILE]);
    expect(digestFile(join(f.tokenDir, `${token}.token`))).toBe(digest(`${token}\nallow RT1_TestComponent Bump\n`));
    expect(s.profile).toBe(f.profile);
  });

  it("makes one token for concurrent first calls", async () => {
    const f = fixture();
    const newToken = vi.fn(() => TOKEN(7));
    const { s } = session(f, { newToken });
    expect((await Promise.all([s.token(ALLOW), s.token(ALLOW)])).map((t) => t === TOKEN(7))).toEqual([true, true]);
    expect(newToken.mock.calls.length).toBe(1);
    expect(list(f.tokenDir)).toHaveLength(1);
  });

  it("refuses a deleted token file and never makes it again", async () => {
    const f = fixture();
    const { s } = session(f);
    const token = await s.token(ALLOW);
    unlinkSync(join(f.tokenDir, `${token}.token`));
    expect(await refusal(s.token(ALLOW))).toBe("session token file is gone; start a new session");
    expect(await refusal(s.token(ALLOW))).toContain("session token file is gone");
    expect(list(f.tokenDir)).toEqual([]);
  });

  it("refuses a token file that became a folder", async () => {
    const f = fixture();
    const { s } = session(f);
    const token = await s.token(ALLOW);
    unlinkSync(join(f.tokenDir, `${token}.token`));
    mkdirSync(join(f.tokenDir, `${token}.token`));
    expect(await refusal(s.token(ALLOW))).toContain("session token file is gone");
  });

  async function refusesUntouched(f: Fixture, named: string) {
    const before = snapshot(f.base);
    const error = await refusal(session(f).s.token(ALLOW));
    expect(error).toContain(named);
    expect(error).not.toContain("<token>");
    return { before, after: snapshot(f.base) };
  }

  it("refuses a missing profile folder and does not make it", async () => {
    const f = fixture();
    rmSync(f.profile, { recursive: true });
    const { before, after } = await refusesUntouched(f, f.profile);
    expect(after).toEqual(before);
    writeFileSync(f.profile, "a file");
    await refusesUntouched(f, f.profile);
  });

  it("refuses a forbidden profile folder", async () => {
    const f = fixture();
    process.env.ENFUSION_FORBIDDEN_DIRS = f.profileRoot;
    const { before, after } = await refusesUntouched(f, f.profile);
    expect(after).toEqual(before);
  });

  it.each(["EnfusionMCP", "EnfusionMCP/runtime"])("refuses a linked %s folder and writes nothing through it", async (at) => {
    for (const missingChild of [true, false]) {
      const f = fixture();
      const target = join(f.base, "target");
      mkdirSync(missingChild ? target : join(target, "runtime"), { recursive: true });
      mkdirSync(join(f.profile, ...at.split("/").slice(0, -1)), { recursive: true });
      junction(target, join(f.profile, ...at.split("/")));
      const { before, after } = await refusesUntouched(f, f.tokenDir);
      expect(after).toEqual(before);
    }
  });

  it("writes and checks nothing through a runtime folder replaced by a junction", async () => {
    const f = fixture();
    const { s, close } = session(f);
    const token = await s.token(ALLOW);
    const target = join(f.base, "target");
    put(join(target, `${token}.token`), `${token}\n`);
    rmSync(f.tokenDir, { recursive: true });
    junction(target, f.tokenDir);
    expect(await refusal(s.token(ALLOW))).toContain("a link or a file is in the way");
    close();
    expect(list(target)).toEqual([FILE]);
  });

  it("accepts a profile folder reached through a junction, as its real path", async () => {
    const f = fixture();
    const real = join(f.base, "real-profile");
    mkdirSync(real);
    rmSync(f.profile, { recursive: true });
    junction(real, f.profile);
    const { s } = session(f);
    const token = await s.token(ALLOW);
    expect(s.profile).toBe(realpathSync.native(real));
    expect(list(join(real, "EnfusionMCP", "runtime"))).toEqual([FILE]);
    expect(there(f, token)).toBe(true);
  });

  it("takes the profile root from ENFUSION_WORKBENCH_PROFILE", async () => {
    const f = fixture();
    process.env.ENFUSION_WORKBENCH_PROFILE = f.profileRoot;
    const server = { server: {} as { onclose?: () => void } };
    const s = new RuntimeSession(server as unknown as McpServer, f.config);
    const token = await s.token(ALLOW);
    expect(/^[0-9a-f]{32}$/.test(token)).toBe(true);
    expect(list(f.tokenDir)).toEqual([FILE]);
    server.server.onclose!();
    expect(list(f.tokenDir)).toEqual([FILE]);
  });

  it("leaves an existing token file alone", async () => {
    const f = fixture();
    const path = join(f.tokenDir, `${TOKEN(5)}.token`);
    put(path, "someone else's");
    const made = session(f, { newToken: () => TOKEN(5) });
    const error = await refusal(made.s.token(ALLOW));
    expect(error).toContain("EEXIST");
    expect(error).not.toContain("<token>");
    made.close();
    expect(digestFile(path)).toBe(digest("someone else's"));
  });

  const eperm = (path: string) => Object.assign(new Error(`EPERM: ${path}`), { code: "EPERM" });
  const failsOnWrite = (fd: number, text: string) => {
    writeFileSync(fd, text.slice(0, 40));
    throw eperm("write");
  };
  const failedCreation = async (f: Fixture, deps: Partial<RuntimeSessionDeps>) => {
    const error = await refusal(session(f, { newToken: () => TOKEN(9), ...deps }).s.token(ALLOW));
    expect(error).not.toContain("<token>");
    return error;
  };

  it("leaves nothing when the token file cannot be created", async () => {
    const f = fixture();
    const error = await failedCreation(f, {
      open: (path) => {
        throw eperm(path);
      },
    });
    expect(error).toContain(`could not create the token file in ${f.tokenDir} (EPERM)`);
    expect(list(f.tokenDir)).toEqual([]);
  });

  it("deletes a partly written token file at once", async () => {
    const f = fixture();
    expect(await failedCreation(f, { write: failsOnWrite })).toContain(`could not write the token file in ${f.tokenDir}`);
    expect(list(f.tokenDir)).toEqual([]);
  });

  it("refuses with the write's error when the partly written file cannot be deleted", async () => {
    const f = fixture();
    const error = await failedCreation(f, {
      write: failsOnWrite,
      unlink: (path) => {
        throw eperm(path);
      },
    });
    expect(error).toContain(`could not write the token file in ${f.tokenDir} (EPERM)`);
    expect(list(f.tokenDir)).toEqual([FILE]);
  });
});

describe("folders swapped mid-session", () => {
  async function failedOnce(f: Fixture) {
    let fail = true;
    const made = session(f, {
      open: (path) => {
        if (fail) throw Object.assign(new Error("no"), { code: "EPERM" });
        return openSync(path, "wx");
      },
    });
    expect(await refusal(made.s.token(ALLOW))).toContain("EPERM");
    fail = false;
    return made;
  }

  it.each([["the profile folder", []], ["EnfusionMCP", ["EnfusionMCP"]]])("creates nothing in the target when %s became a junction before a retry", async (_name, below) => {
    const f = fixture();
    const { s } = await failedOnce(f);
    const swapped = join(f.profile, ...below);
    const target = join(f.base, "target");
    mkdirSync(target);
    rmSync(swapped, { recursive: true });
    junction(target, swapped);
    expect(await refusal(s.token(ALLOW))).toContain("a link or a file is in the way");
    expect(snapshot(target)).toEqual([]);
  });
});

describe("close and exit", () => {
  async function held(how: string) {
    const f = fixture();
    const listeners = process.listeners("exit");
    const { s, close } = session(f);
    const token = await s.token(ALLOW);
    const end = () => {
      const lines: string[] = [];
      const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" ")));
      try {
        if (how === "close") close();
        else for (const l of process.listeners("exit").filter((l) => !listeners.includes(l))) l(0);
      } finally {
        spy.mockRestore();
      }
      return lines.map(redact);
    };
    const file = join(f.tokenDir, `${token}.token`);
    return { f, token, file, text: `${token}\nallow RT1_TestComponent Bump\n`, end };
  }
  type Case = Awaited<ReturnType<typeof held>>;

  const warned = (f: Fixture, lines: string[]) => {
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`WARN: This session's runtime token file was left in ${f.tokenDir};`);
    expect(lines[0]).not.toContain("<token>");
    expect(lines[0]).not.toContain(".token");
  };

  it.each(["close", "exit"])("leaves the unchanged file at %s, with one warning", async (how) => {
    const c = await held(how);
    warned(c.f, c.end());
    expect(digestFile(c.file)).toBe(digest(c.text));
  });

  const CHANGED: [string, (c: Case) => string][] = [
    ["one byte appended", (c) => `${c.text}x`],
    ["1 MiB appended", (c) => c.text + "x".repeat(1 << 20)],
    ["the last byte gone", (c) => c.text.slice(0, -1)],
    ["only line 1", (c) => `${c.token}\n`],
    ["nothing", () => ""],
    ["the token and a bare CR", (c) => `${c.token}\r`],
    ["CRLF line ends", (c) => c.text.replace(/\n/g, "\r\n")],
    ["another token", (c) => c.text.replace(c.token, TOKEN(0x52))],
    ["one byte changed", (c) => c.text.replace("Bump", "Bumq")],
  ];

  describe.each(["close", "exit"])("at %s", (how) => {
    it.each(CHANGED)("leaves a file with %s", async (_name, change) => {
      const c = await held(how);
      writeFileSync(c.file, change(c));
      const after = digest(change(c));
      warned(c.f, c.end());
      expect(digestFile(c.file)).toBe(after);
    });

    it.each(["a link", "a folder"])("leaves %s at the token path", async (what) => {
      const c = await held(how);
      const target = join(c.f.base, "target");
      put(join(target, "keep.txt"), "x");
      unlinkSync(c.file);
      if (what === "a link") junction(target, c.file);
      else mkdirSync(c.file);
      const before = snapshot(c.f.base);
      warned(c.f, c.end());
      expect(snapshot(c.f.base)).toEqual(before);
    });

    it.each([["runtime", ["EnfusionMCP", "runtime"]], ["EnfusionMCP", ["EnfusionMCP"]]])("changes nothing through %s turned into a junction", async (_name, below) => {
      const c = await held(how);
      const swapped = join(c.f.profile, ...below);
      const target = join(c.f.base, "target");
      renameSync(swapped, target);
      junction(target, swapped);
      const before = snapshot(target);
      warned(c.f, c.end());
      expect(snapshot(target)).toEqual(before);
    });

    it.each(["folder", "file"])("warns when the %s is missing", async (what) => {
      const c = await held(how);
      rmSync(what === "folder" ? c.f.tokenDir : c.file, { recursive: true });
      warned(c.f, c.end());
      expect(list(c.f.tokenDir)).toEqual([]);
    });

  });

  it("leaves both sessions' files, warns once each and drops the exit listener", async () => {
    const f = fixture();
    const listeners = process.listenerCount("exit");
    const a = session(f);
    const b = session(f);
    const ta = await a.s.token(ALLOW);
    const tb = await b.s.token(ALLOW);
    expect(process.listenerCount("exit")).toBe(listeners + 1);
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    a.close();
    a.close();
    expect(spy.mock.calls.length).toBe(1);
    expect(process.listenerCount("exit")).toBe(listeners + 1);
    b.close();
    expect(spy.mock.calls.length).toBe(2);
    spy.mockRestore();
    expect([there(f, ta), there(f, tb)]).toEqual([true, true]);
    expect(process.listenerCount("exit")).toBe(listeners);
    expect(await refusal(a.s.token(ALLOW))).toContain("this session is closed");
  });

  it("chains an existing onclose and removes itself after running", () => {
    const f = fixture();
    const previous = vi.fn();
    const server = { server: { onclose: previous as (() => void) | undefined } };
    new RuntimeSession(server as unknown as McpServer, f.config);
    expect(server.server.onclose).not.toBe(previous);
    server.server.onclose!();
    expect(previous).toHaveBeenCalledTimes(1);
    expect(server.server.onclose).toBe(previous);
    expect(list(f.tokenDir)).toEqual([]);
  });
});
