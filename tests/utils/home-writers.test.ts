import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { constants, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "../helpers/rm-tree.js";

const temp = await vi.hoisted(async () => {
  const { mkdtempSync, realpathSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "emcp-home-")));
  process.env.USERPROFILE = process.env.HOME = dir;
  return dir;
});
const look = vi.hoisted(() => ({ at: undefined as RegExp | undefined, then: undefined as (() => void) | undefined }));
const opened = vi.hoisted(() => ({ before: undefined as ((file: string, flags: number) => void) | undefined }));
vi.mock("node:fs", async (orig) => {
  const m = await orig<typeof import("node:fs")>();
  return {
    ...m,
    openSync: ((file: string, flags: number, mode?: number) => {
      opened.before?.(file, flags);
      return m.openSync(file, flags, mode);
    }) as typeof m.openSync,
    lstatSync: ((p: string, o: never) => {
      const found = m.lstatSync(p, o);
      if (look.at?.test(String(p))) {
        look.at = undefined;
        look.then?.();
      }
      return found;
    }) as typeof m.lstatSync,
  };
});

const { MCP_HOME } = await import("../../src/config.js");
const H = await import("../../src/utils/held-files.js");
const { WATCH_DIR, claimWatch, createWatcher, runWatcher, alerts } = await import("../../src/watchdog/wb-watch.js");
const { saveSnapshot } = await import("../../src/watchdog/settings-drift.js");
const { copyCrashFiles } = await import("../../src/watchdog/auth.js");
const { watchAction } = await import("../../src/tools/wb-watch-tool.js");
const { WORKBENCH_INSTANCES, pidInstanceFile, writeInstance, writeJsonReplacing } = await import("../../src/utils/instances.js");
const { MISSION_ROOT, clearDeps } = await import("../../src/tools/mission-server.js");
const { loadToken } = await import("../../src/http/token.js");
const { downloadDocs } = await import("../../src/scraper/source-remote.js");

const outside = join(temp, "outside");
const sentinel = () => readdirSync(outside).map((n) => [n, readFileSync(join(outside, n), "utf-8")]);
const UNTOUCHED = [["keep.txt", "keep"]];
const win = process.platform === "win32";

beforeEach(() => {
  rmSync(MCP_HOME, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "keep.txt"), "keep");
});
afterEach(() => {
  H.heldSeam.before = undefined;
  H.heldSeam.paused = undefined;
  H.heldSeam.looks = undefined;
  look.at = undefined;
  opened.before = undefined;
  vi.unstubAllGlobals();
});
afterAll(() => rmSync(temp, { recursive: true, force: true }));

const junction = (at: string) => {
  mkdirSync(join(at, ".."), { recursive: true });
  symlinkSync(outside, at, "junction");
};
const inst = { kind: "workbench" as const, name: "wb", pid: 7, ownerPid: 1, ownerStartedAt: 1, startedAt: 1, exe: "x.exe" };

it.skipIf(!win).each(["regular", "gone", "directory", "junction", "hard link"])("I4: crash copy inspects an occupied name without creating it (%s)", async (kind) => {
  const root = join(MCP_HOME, "crashes");
  const run = join(root, "run");
  const output = join(run, "console.log");
  mkdirSync(run, { recursive: true });
  writeFileSync(join(outside, "console.log"), "source bytes");
  if (kind === "directory") mkdirSync(output);
  else if (kind === "junction") symlinkSync(outside, output, "junction");
  else if (kind === "hard link") linkSync(join(outside, "console.log"), output);
  else writeFileSync(output, "first");
  const ops: string[] = [];
  H.heldSeam.before = (c) => {
    ops.push(c.op);
    if (c.op === "inspect" && c.name === "console.log") {
      expect(c.digest).toBeUndefined();
      if (kind === "gone") rmSync(output);
    }
  };
  const result = await copyCrashFiles(outside, root, "", 0, "run");
  expect(ops).toContain("publish");
  expect(ops).toContain("inspect");
  expect(ops).not.toContain("keep");
  expect(ops).not.toContain("look");
  if (kind === "regular") {
    expect(result.copied).toEqual([{ name: "console.log", size: 5 }]);
    expect(readFileSync(output, "utf8")).toBe("first");
  } else {
    expect(result.copied).toEqual([]);
    expect(result.missing.find((text) => text.startsWith("console.log ("))).toMatch(/no longer there|link|folder/i);
    expect(Boolean(lstatSync(output, { throwIfNoEntry: false }))).toBe(kind !== "gone");
  }
});

const watcher = (stateDir: string, settingsRoots?: string[]) =>
  createWatcher(
    { pid: 4242, owned: false, auto: true, stateDir, dismiss: "never", autoRecover: false, recoverAfterMin: 5, host: "127.0.0.1", port: 1, settingsRoots },
    { sample: () => undefined, identity: async () => ({ state: "unknown" }), now: () => 1_000, dismiss: async () => "" }
  );

describe("the home acts on real folders", () => {
  it.runIf(win)("a valid watcher observation does not report success when state publication fails", async () => {
    await H.homeMkdir(WATCH_DIR);
    await H.homeMkdir(WORKBENCH_INSTANCES);
    const run = { pid: 4242, created: 1_000, exe: "C:\\fixture\\ArmaReforgerWorkbenchSteamDiag.exe" };
    await writeInstance(pidInstanceFile(WORKBENCH_INSTANCES, run.pid), {
      ...inst, ...run, port: 5775, ownerPid: 101, ownerCreated: 900,
    });
    const identity = vi.fn(async () => ({ state: "present" as const, identity: run }));
    const w = createWatcher({
      ...run, startTime: run.created, owner: { pid: 101, created: 900 }, owned: true, stateDir: WATCH_DIR,
      dismiss: "never", autoRecover: false, recoverAfterMin: 5, host: "127.0.0.1", port: 5775,
    }, { identity, sample: () => undefined, now: () => 2_000, dismiss: vi.fn() });
    await w.init();
    const path = join(WATCH_DIR, `${run.pid}.json`);
    const initial = readFileSync(path, "utf-8");
    H.heldSeam.before = (c) => {
      if (c.op === "stage" && c.name === `${run.pid}.json`) throw new Error("fixture state publication refused");
    };
    await expect(w.tick()).rejects.toThrow("fixture state publication refused");
    expect(identity).toHaveBeenCalledTimes(2);
    expect(readFileSync(path, "utf-8")).toBe(initial);
    expect(JSON.parse(initial)).not.toHaveProperty("process");
    expect(sentinel()).toEqual(UNTOUCHED);
  });

  it("I1: with no link every act does what it says", async () => {
    const dir = join(MCP_HOME, "a", "b");
    await H.homeMkdir(dir);
    const f = join(dir, "f");
    expect(await H.homeWriteExclusive(f, "one")).toBe(true);
    expect(await H.homeWriteExclusive(f, "two")).toBe(false);
    expect(readFileSync(f, "utf-8")).toBe("one");
    await H.homeReplace(f, "three");
    await H.homeAppend(f, " four");
    await H.homeAppend(join(dir, "log"), "new");
    expect(readFileSync(f, "utf-8")).toBe("three four");
    await H.homeRename(f, join(MCP_HOME, "a", "g"));
    await expect(H.homeRename(join(dir, "log"), join(MCP_HOME, "a", "g")) as Promise<void>).rejects.toThrow();
    expect(await H.homeRemove(join(MCP_HOME, "a", "g"), H.sha256("other"))).toBe(false);
    expect(await H.homeRemove(join(MCP_HOME, "a", "g"), H.sha256("three four"))).toBe(true);
    expect(await H.homeRemove(join(MCP_HOME, "a", "missing"))).toBe(true);
    expect(readdirSync(dir)).toEqual(["log"]);
  });

  it.each(["", "watch", "instances", "mission-server", "server-downloads", "scratch"])(
    "I2: a junction at the data folder%s refuses every act before any write",
    async (name) => {
      const at = join(MCP_HOME, name);
      junction(at);
      const f = join(at, "sub", "f");
      const refused = /junction, link or other reparse point/;
      for (const act of [
        () => H.homeMkdir(join(at, "sub")),
        () => H.homeWriteExclusive(f, "x"),
        () => H.homeReplace(join(at, "f"), "x"),
        () => H.homeAppend(join(at, "f"), "x"),
        () => H.homeRemove(join(at, "keep.txt")),
      ]) await expect(async () => act()).rejects.toThrow(refused);
      expect(sentinel()).toEqual(UNTOUCHED);
    }
  );

  it("I2: a junction itself is removed as a link", async () => {
    junction(join(MCP_HOME, "jump"));
    expect(await H.homeRemove(join(MCP_HOME, "jump"))).toBe(true);
    expect(lstatSync(join(MCP_HOME, "jump"), { throwIfNoEntry: false })).toBeUndefined();
    expect(sentinel()).toEqual(UNTOUCHED);
  });

  it("I3: a hard link at the name is never written: a replace takes its place, an append refuses", async () => {
    mkdirSync(MCP_HOME, { recursive: true });
    const f = join(MCP_HOME, "f");
    linkSync(join(outside, "keep.txt"), f);
    await expect(H.homeAppend(f, "x") as Promise<void>).rejects.toMatchObject({
      message: `refused: ${f} ${win ? "has a second hard link" : "is not a regular file with one link"}`,
    });
    expect(await H.homeWriteExclusive(f, "x")).toBe(false);
    await H.homeReplace(f, "mine");
    expect(readFileSync(f, "utf-8")).toBe("mine");
    expect(sentinel()).toEqual(UNTOUCHED);
  });
});

function convert(dir: string, target: string): string {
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
[Console]::Out.Write([T]::Set($env:EMCP_DIR, $m.ToArray()))`;
  return execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
    encoding: "utf-8", windowsHide: true, env: { ...process.env, EMCP_DIR: dir, EMCP_TARGET: target }, stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

describe.runIf(win)("a folder swapped between the check and the act", () => {
  it("I4: the write stays on the held folder and nothing reaches the junction target", async () => {
    const dir = join(MCP_HOME, "swap");
    mkdirSync(dir, { recursive: true });
    let converted = "";
    look.at = /swap[\\/]f$/;
    look.then = () => (converted = convert(dir, outside));
    await expect(H.homeReplace(join(dir, "f"), "x") as Promise<void>).rejects.toThrow(/temporary file could not be created/);
    expect(converted).toBe("converted");
    expect(sentinel()).toEqual(UNTOUCHED);
  });

  it("I4: the watcher's state write does the same", async () => {
    mkdirSync(WATCH_DIR, { recursive: true });
    let converted = "";
    look.at = /watch[\\/]4242\.json$/;
    look.then = () => (converted = convert(WATCH_DIR, outside));
    await expect(watcher(WATCH_DIR).init() as Promise<void>).rejects.toThrow(/temporary file could not be created|junction/);
    expect(converted).toBe("converted");
    expect(sentinel()).toEqual(UNTOUCHED);
  });

  it("I9 (Q4): an empty held folder turned into a junction before its pin file lands gets nothing, and the hold fails", async () => {
    const dir = join(MCP_HOME, "pin");
    mkdirSync(dir, { recursive: true });
    let converted = "";
    H.heldSeam.paused = (path) => void (path.endsWith("pin") && !converted && (converted = convert(dir, outside)));
    await expect(H.hold(dir, { create: true, pin: true })).rejects.toThrow(/no file could be held/);
    expect(converted).toBe("converted");
    expect(sentinel()).toEqual(UNTOUCHED);
  });

  it("a held folder cannot be swapped by a rename", async () => {
    const dir = join(MCP_HOME, "held");
    let moved = "";
    await H.homeHeld(dir, async () => {
      moved = await import("node:fs/promises").then((fs) => fs.rename(dir, `${dir}-moved`)).then(() => "moved", (e: NodeJS.ErrnoException) => e.code!);
    });
    expect(moved).not.toBe("moved");
  });
});

describe("the writers", () => {
  it("F1: first fallback append is exclusive and a raced hard link is refused on the open descriptor", async () => {
    H.heldSeam.looks = true;
    const file = join(MCP_HOME, "events.jsonl");
    const flags: number[] = [];
    opened.before = (p, f) => { if (p === file) flags.push(f); };
    await H.homeAppend(file, "first\n");
    expect(readFileSync(file, "utf-8")).toBe("first\n");
    expect(flags[0] & (constants.O_CREAT | constants.O_EXCL)).toBe(constants.O_CREAT | constants.O_EXCL);
    const swap = () => {
      rmSync(file);
      linkSync(join(outside, "keep.txt"), file);
    };
    opened.before = (p, f) => { if (p === file && !(f & constants.O_EXCL)) swap(); };
    await expect(H.homeAppend(file, "second\n") as Promise<void>).rejects.toThrow(/link/);
    expect(sentinel()).toEqual(UNTOUCHED);
  });

  it.runIf(win)("F2: wb_watch does not end a watcher replaced while its stop marker is written", async () => {
    mkdirSync(WATCH_DIR, { recursive: true });
    writeFileSync(join(WATCH_DIR, "42.lock"), "43");
    writeFileSync(join(WATCH_DIR, "42.json"), JSON.stringify({ pid: 42, watcherPid: 43, state: "ok", since: 1, updated: 1,
      lastLines: [], actions: [], owned: false, dismiss: "never", autoRecover: false }));
    let created = 1;
    const kill = vi.fn();
    H.heldSeam.before = (c) => { if (c.op === "stage" && c.name === "42.noauto") created++; };
    const r = await watchAction({ pid: 42, action: "stop" }, {
      stateDir: WATCH_DIR, proc: (pid) => ({ pid, ppid: 1, cmd: "node dist/wb-watch.js --pid 42", exe: process.execPath, created }),
      alive: () => true, owned: () => false, start: vi.fn(), kill, base: { host: "localhost", port: 1 },
    });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("identity changed");
    expect(kill).not.toHaveBeenCalled();
  });
  it("F3: the first empty alerts call writes an empty seen file", async () => {
    expect(await alerts(WATCH_DIR, "empty")).toBe("");
    expect(readFileSync(join(WATCH_DIR, "seen-empty.json"), "utf-8")).toBe("[]");
  });

  it.runIf(win)("F11: exit drift flushes the event queued by a failed snapshot save", async () => {
    const w = watcher(WATCH_DIR, [outside]);
    H.heldSeam.before = (c) => {
      if (c.op === "stage" && c.name === "settings.json") throw new Error("fixture snapshot refusal");
    };
    await w.drift("exit");
    const file = join(WATCH_DIR, "events.jsonl");
    expect(existsSync(file) && readFileSync(file, "utf-8")).toContain("settings check failed: fixture snapshot refusal");
  });

  it("W1: the watcher writes its state, events, lock, snapshot and seen file in the data folder", async () => {
    mkdirSync(WATCH_DIR, { recursive: true });
    await watcher(WATCH_DIR).init();
    expect(JSON.parse(readFileSync(join(WATCH_DIR, "4242.json"), "utf-8")).pid).toBe(4242);
    expect(readFileSync(join(WATCH_DIR, "events.jsonl"), "utf-8")).toContain("attached automatically");
    expect(await claimWatch(WATCH_DIR, 4242)).toEqual({ ok: true });
    expect(readFileSync(join(WATCH_DIR, "4242.lock"), "utf-8")).toBe(String(process.pid));
    await saveSnapshot(WATCH_DIR, { a: ["b"] });
    expect(JSON.parse(readFileSync(join(WATCH_DIR, "settings.json"), "utf-8"))).toEqual({ a: ["b"] });
    expect(await alerts(WATCH_DIR, "s1")).toBe("");
  });

  it("W1: a junction at watch refuses the watcher, the claim and the settings snapshot, naming the link", async () => {
    junction(WATCH_DIR);
    const refused = /watch is a junction, link or other reparse point/;
    await expect(runWatcher({ pid: 4242, owned: false, stateDir: WATCH_DIR, dismiss: "never", autoRecover: false, recoverAfterMin: 5, host: "127.0.0.1", port: 1 })).rejects.toThrow(refused);
    await expect(claimWatch(WATCH_DIR, 4242)).rejects.toThrow(refused);
    await expect(saveSnapshot(WATCH_DIR, {}) as Promise<void>).rejects.toThrow(refused);
    await expect(watcher(WATCH_DIR).init() as Promise<void>).rejects.toThrow(refused);
    expect(sentinel()).toEqual(UNTOUCHED);
  });

  it("W2: a launch record is written, and refused through a junction at instances", async () => {
    const file = pidInstanceFile(WORKBENCH_INSTANCES, 7);
    await writeInstance(file, inst);
    expect(JSON.parse(readFileSync(file, "utf-8")).pid).toBe(7);
    rmSync(WORKBENCH_INSTANCES, { recursive: true, force: true });
    junction(WORKBENCH_INSTANCES);
    expect(() => writeInstance(file, inst)).toThrow(/junction or symbolic link/);
    expect(sentinel()).toEqual(UNTOUCHED);
  });

  it("W3: run.json keeps its times on an update", async () => {
    const run = join(MISSION_ROOT, "2001", "run.json");
    await writeJsonReplacing(run, { a: 1 });
    const before = lstatSync(run).mtimeMs;
    await new Promise((r) => setTimeout(r, 50));
    await writeJsonReplacing(run, { a: 2 }, { keepTimes: true });
    expect(JSON.parse(readFileSync(run, "utf-8"))).toEqual({ a: 2 });
    expect(Math.abs(lstatSync(run).mtimeMs - before)).toBeLessThan(2);
  });

  it.runIf(win)("W3: the deps links are removed as links on Windows", async () => {
    const deps = join(MISSION_ROOT, "2001", "deps");
    junction(join(deps, "Mod"));
    expect(await clearDeps(deps)).toBe("");
    expect(existsSync(deps)).toBe(false);
    expect(sentinel()).toEqual(UNTOUCHED);
  });

  it("R-2: identity-checked removal keeps the published file off Windows", async (ctx) => {
    if (win) return ctx.skip("Windows can remove by the same handle that identifies the file");
    await H.homeMkdir(MCP_HOME);
    await H.homeHeld(MCP_HOME, async (held) => {
      const id = await H.createIdentifiedIn(held!, MCP_HOME, "published", Buffer.from("keep"));
      expect(id).toBeTruthy();
      expect(await H.removeIn(held!, MCP_HOME, "published", undefined, { id })).toBe("changed");
      expect(readFileSync(join(MCP_HOME, "published"), "utf8")).toBe("keep");
    });
  });

  it.runIf(win).each([true, false])("F4: clearDeps keeps a regular file substituted for a link (deps itself: %s)", async (self) => {
    const deps = join(MISSION_ROOT, "2001", "deps");
    const path = self ? deps : join(deps, "Mod");
    junction(path);
    H.heldSeam.before = (c) => {
      if (c.op !== "remove" || c.name !== (self ? "deps" : "Mod")) return;
      rmSync(path);
      writeFileSync(path, "replacement");
    };
    expect(await clearDeps(deps)).toContain("Kept");
    expect(readFileSync(path, "utf-8")).toBe("replacement");
    expect(sentinel()).toEqual(UNTOUCHED);
  });

  it("F6: a resumed in-home cache junction refuses before fetching", async () => {
    const cache = join(MCP_HOME, "cache");
    junction(cache);
    const fetched = vi.fn(async () => new Response(""));
    vi.stubGlobal("fetch", fetched);
    await expect(downloadDocs("arma", cache, true)).rejects.toThrow(/link/);
    expect(fetched).not.toHaveBeenCalled();
    expect(sentinel()).toEqual(UNTOUCHED);
  });

  it("F6: index, fetched page and fallback replace cache hard links without writing their target", async () => {
    const cache = join(MCP_HOME, "cache");
    mkdirSync(cache, { recursive: true });
    const addLink = (name: string) => linkSync(join(outside, "keep.txt"), join(cache, name));
    addLink("annotated.html");
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("annotated.html")) return new Response('<a href="interfaceFetched.html">a</a><a href="interfaceFallback.html">b</a>');
      if (url.endsWith("interfaceFallback.html")) return new Response(null, { status: 404 });
      if (url.endsWith("interfaceFetched.html")) addLink("interfaceFetched.html");
      return new Response("download");
    }));
    await expect(downloadDocs("arma", cache, true, { read: (name) => { addLink(name); return "fallback"; }, *list() {} })).resolves.toBe(cache);
    expect(readFileSync(join(cache, "annotated.html"), "utf8")).toContain("interfaceFetched");
    expect(readFileSync(join(cache, "interfaceFetched.html"), "utf8")).toBe("download");
    expect(readFileSync(join(cache, "interfaceFallback.html"), "utf8")).toBe("fallback");
    expect(sentinel()).toEqual(UNTOUCHED);
  });

  it("F6: the scratch, capture and text-store holder refuses a linked home", async () => {
    junction(MCP_HOME);
    for (const folder of ["scratch", "captures", "pak-text"]) {
      await expect(H.holdBelow(MCP_HOME, [folder]).then(async ({ held }) => held.release())).rejects.toThrow(/link/);
    }
    expect(sentinel()).toEqual(UNTOUCHED);
  });

  it.runIf(win).each([true, false])("W6: the scraper refuses if its cache parent changes before the hold (junction: %s)", async (link) => {
    const parent = join(temp, ".scraper-cache");
    const moved = join(temp, "moved-cache");
    const cache = join(parent, "arma");
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, "old.txt"), "old");
    mkdirSync(join(outside, "arma"));
    writeFileSync(join(outside, "arma", "old.txt"), "keep");
    const fetched = vi.fn(async () => new Response(""));
    vi.stubGlobal("fetch", fetched);
    H.heldSeam.before = (c) => {
      if (c.op !== "open" || c.path !== parent) return;
      H.heldSeam.before = undefined;
      renameSync(parent, moved);
      if (link) junction(parent);
    };
    try {
      await expect(downloadDocs("arma", cache)).rejects.toThrow(link ? /\.scraper-cache is a junction/ : /\.scraper-cache could not be held/);
      expect(fetched).not.toHaveBeenCalled();
      expect(readFileSync(join(outside, "arma", "old.txt"), "utf-8")).toBe("keep");
      expect(readFileSync(join(moved, "arma", "old.txt"), "utf-8")).toBe("old");
    } finally {
      rmSync(parent, { recursive: true, force: true });
      rmSync(moved, { recursive: true, force: true });
    }
  });

  it("W5: the token is made once and read unchanged; a link at its name or at the data folder refuses", async () => {
    const token = await loadToken();
    expect(await loadToken()).toBe(token);
    expect(readdirSync(MCP_HOME)).toEqual(["http-token"]);
    const file = join(MCP_HOME, "http-token");
    rmSync(file);
    symlinkSync(join(outside, "nowhere"), file, "junction");
    await expect(Promise.resolve(loadToken())).rejects.toThrow(/junction or symbolic link/);
    expect(sentinel()).toEqual(UNTOUCHED);
    rmSync(MCP_HOME, { recursive: true, force: true });
    junction(MCP_HOME);
    await expect(Promise.resolve(loadToken())).rejects.toThrow(/junction or symbolic link/);
    expect(sentinel()).toEqual(UNTOUCHED);
  });

  it.runIf(win)("F5: token read refuses a junction substituted before the read", async () => {
    const file = join(MCP_HOME, "http-token");
    await loadToken();
    const swap = () => {
      rmSync(file);
      symlinkSync(outside, file, "junction");
    };
    look.at = /http-token$/;
    look.then = swap;
    H.heldSeam.before = (c) => { if (c.op === "look" && c.name === "http-token") swap(); };
    await expect(loadToken() as Promise<string>).rejects.toThrow(/link/);
    expect(sentinel()).toEqual(UNTOUCHED);
  });

  it("F5: token read refuses a valid token that has a second hard link", async () => {
    const file = join(MCP_HOME, "http-token");
    await loadToken();
    linkSync(file, join(outside, "second"));
    await expect(loadToken() as Promise<string>).rejects.toThrow(/link/);
  });

  it("W7: the client profile and server folders take the same refusal, and a log is opened only on its own file", async () => {
    junction(join(MCP_HOME, "client-profiles"));
    await expect(H.homeMkdir(join(MCP_HOME, "client-profiles", "game")) as Promise<void>).rejects.toThrow(/junction/);
    mkdirSync(join(MCP_HOME, "steamcmd"));
    linkSync(join(outside, "keep.txt"), join(MCP_HOME, "steamcmd", "install-server.log"));
    let ran = false;
    await expect(H.homeOpen(join(MCP_HOME, "steamcmd", "install-server.log"), () => (ran = true)) as Promise<boolean>).rejects.toThrow(/second hard link/);
    expect(ran).toBe(false);
    expect(sentinel()).toEqual(UNTOUCHED);
  });
});
