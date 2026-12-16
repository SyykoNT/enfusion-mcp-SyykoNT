import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../../src/config.js";
import { rmSync } from "../helpers/rm-tree.js";

const home = vi.hoisted(() => ({ guide: "" }));
vi.mock("../../src/utils/coalition-paths.js", async orig => ({
  ...(await orig<typeof import("../../src/utils/coalition-paths.js")>()), guideProjectsDir: () => home.guide,
}));
vi.mock("node:child_process", async orig => {
  const cp = await orig<typeof import("node:child_process")>();
  return { ...cp, execFileSync: vi.fn(cp.execFileSync) };
});
vi.mock("node:fs", async orig => {
  const fs = await orig<typeof import("node:fs")>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync), lstatSync: vi.fn(fs.lstatSync), readdirSync: vi.fn(fs.readdirSync) };
});

const { worldDiff, resolveWorldDiffGit } = await import("../../src/tools/world-diff.js");
const { registerTools } = await import("../../src/server.js");
const { TOOL_TABLE, PROFILE_TOOLS } = await import("../../src/http/allowlist.js");
const { resolveToolset, TOOLSETS } = await import("../../src/toolsets.js");
const { realPathOf } = await import("../../src/utils/safe-path.js");
const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
const cp = await vi.importActual<typeof import("node:child_process")>("node:child_process");

const spawns = vi.mocked(execFileSync);
const reads = vi.mocked(readFileSync);
const windows = process.platform === "win32";
const exeName = windows ? "git.exe" : "git";
const W = "Worlds/T/W.ent", L = "Worlds/T/W_Layers", A = `${L}/A.layer`, B = `${L}/B.layer`, C = `${L}/C.layer`;
const M = "Missions/T/mission.conf";
const mission = (field = W, desc = "old") => `SCR_MissionHeader {\nWorld "${field}"\nm_sDescription "${desc}"\n}`;
const ent = (extra = "") => `Thing : "Fixture.et" {\ncoords 0 0 0\n${extra}\n}\n`;
const head = 'SubScene { Parent "Parent.ent" }\n';
const zero = { added: 0, removed: 0, moved: 0, renamed: 0, rotated: 0, class: 0, prefab: 0, layer: 0, changed: 0,
  coordsAdded: 0, coordsRemoved: 0, anglesAdded: 0, anglesRemoved: 0, header: 0 };
let root: string, project: string, repo: string, outside: string, gitExe: string, config: Config, fixtureEnv: NodeJS.ProcessEnv;
const put = (path: string, text: string | Buffer) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const save = (p: string, text: string | Buffer) => put(join(repo, p), text);
const slot = (p: string) => join(repo, ".git", p);
const g = (...args: string[]) => cp.execFileSync(gitExe, ["-C", repo, ...args], {
  env: fixtureEnv, cwd: dirname(gitExe), stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", windowsHide: true,
}).trim();
function commit() {
  g("add", "-A");
  g("commit", "-qm", "Fixture change");
  return g("rev-parse", "HEAD");
}
function init() {
  const template = join(root, "empty-template");
  mkdirSync(template, { recursive: true });
  g("init", "-q", "-b", "main", `--template=${template}`);
  g("config", "user.name", "Fixture");
  g("config", "user.email", "fixture@example.invalid");
  g("config", "core.autocrlf", "false");
}
const baseline = () => {
  init();
  save(W, head);
  save(A, ent());
  save(M, mission());
  return commit();
};
const run = (args: Parameters<typeof worldDiff>[1]) => {
  spawns.mockClear();
  reads.mockClear();
  return worldDiff(config, { format: "json", ...args });
};
const data = (args: Parameters<typeof worldDiff>[1]) => {
  const res = run(args);
  return { error: res.isError, json: JSON.parse(res.text), text: res.text };
};
const revisions = (from: string, to: string | undefined, path = W) => data({ repo, from, to, path });
const incomplete = (r: ReturnType<typeof data>, filename: string, reason?: string) => {
  expect(r).toMatchObject({ error: true, json: { title: expect.stringMatching(/^Incomplete:/), complete: false } });
  expect(r.text).not.toContain("No changes");
  expect(r.json.files).toEqual(expect.arrayContaining([expect.objectContaining({
    path: expect.stringContaining(filename), status: "unreadable", ...(reason ? { reason: expect.stringContaining(reason) } : {}),
  })]));
};
const inspect = (args: Parameters<typeof worldDiff>[1], text: string, n = 0) => {
  const r = data(args);
  expect(r).toMatchObject({ error: true, json: { reason: expect.stringContaining(text) } });
  expect(spawns).toHaveBeenCalledTimes(n);
  return r;
};
function linkTest(path: string, target: string, directory: boolean, ctx: { skip: () => void }) {
  try { symlinkSync(target, path, directory ? windows ? "junction" : "dir" : "file"); }
  catch (e) {
    if (!["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
    console.info(`Link fixture skipped: ${(e as NodeJS.ErrnoException).code}`);
    ctx.skip();
  }
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "world-diff-")));
  project = join(root, "projects");
  outside = join(root, "outside");
  repo = join(project, "fixture");
  home.guide = join(root, "guide");
  for (const p of [repo, outside, home.guide]) mkdirSync(p, { recursive: true });
  config = { projectPath: project, autoWatch: false } as Config;
  fixtureEnv = {};
  for (const k of ["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP"]) if (process.env[k] !== undefined) fixtureEnv[k] = process.env[k];
  const empty = join(root, "empty-gitconfig");
  put(empty, "");
  Object.assign(fixtureEnv, { HOME: outside, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: empty, GIT_TERMINAL_PROMPT: "0" });
  gitExe = resolveWorldDiffGit([realPathOf(root)], repo);
});
afterEach(() => {
  reads.mockImplementation(fs.readFileSync);
  spawns.mockImplementation(cp.execFileSync);
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("disk and revision modes", () => {
  it("compares identical nonempty disk files, identical SHAs and CRLF/BOM against LF", () => {
    const from = baseline();
    const payload = ent() + ent("other 2");
    save(A, payload);
    const to = commit();
    save(A, "\ufeff" + payload.replaceAll("\n", "\r\n"));
    for (const r of [data({ a: join(repo, A), b: join(repo, A) }), revisions(to, to, A), revisions(to, undefined, A)]) {
      expect(r).toMatchObject({ error: false, json: { title: "No changes", complete: true, changed: false, totals: { before: 2, after: 2, ...zero } } });
    }
    expect(revisions(from, to, A).json.totals.added).toBe(1);
  });

  it("counts file status independently and matches A to C, keeping B in place", () => {
    baseline();
    save(B, ent());
    const from = commit();
    renameSync(join(repo, A), join(repo, C));
    const to = commit();
    for (const r of [revisions(from, to), revisions(from, undefined)]) {
      expect(r).toMatchObject({ error: false, json: { changed: true, complete: true, totals: { ...zero, layer: 1, filesAdded: 1, filesDeleted: 1, before: 2, after: 2 } } });
      expect(r.json.files).toEqual(expect.arrayContaining([{ path: A, side: "from", status: "file deleted" }, expect.objectContaining({ path: C, status: "file added" })]));
      expect(r.json.layers.find((l: { name: string }) => l.name === "C").changed[0].details.layer).toEqual({ before: "A", after: "C" });
    }
  });

  it("reports a genuinely deleted layer and its unmatched entity", () => {
    const from = baseline();
    unlinkSync(join(repo, A));
    const to = commit();
    const r = revisions(from, to);
    expect(r).toMatchObject({ error: false, json: { complete: true, totals: { ...zero, removed: 1, filesDeleted: 1 } } });
    expect(r.json.files).toContainEqual({ path: A, side: "from", status: "file deleted" });
  });

  it("recognizes an empty layer as a change", () => {
    const from = baseline();
    save(B, "");
    const r = revisions(from, commit());
    expect(r).toMatchObject({ error: false, json: { changed: true, complete: true, totals: { ...zero, before: 1, after: 1, filesAdded: 1 } } });
    expect(r.json.files).toContainEqual({ path: B, side: "to", status: "file added" });
  });

  it("takes .ent or _Layers inputs on disk and includes matching mission headers", () => {
    const alternate = join(project, "copy");
    save(W, head);
    save(A, ent());
    save(M, mission());
    put(join(alternate, W), head);
    put(join(alternate, A), ent("color 2"));
    put(join(alternate, M), mission(W, "new"));
    const a = data({ a: join(repo, W), b: join(alternate, W) });
    const b = data({ a: join(repo, L), b: join(alternate, L) });
    expect(a.json).toEqual(b.json);
    expect(a).toMatchObject({ error: false, json: { totals: { before: 1, after: 1, ...zero, changed: 1, header: 1 } } });
  });

  it("reports a world added and warns when a .ent has no _Layers", () => {
    init();
    save("initial.txt", "fixture");
    const from = commit();
    save(W, head);
    save(A, ent());
    save(M, mission());
    const to = commit();
    expect(revisions(from, to)).toMatchObject({ error: false, json: { totals: { added: 1, before: 0, after: 1 }, files: expect.arrayContaining([{ path: W, side: "to", status: "world added" }]) } });
    unlinkSync(join(repo, A));
    rmSync(join(repo, L), { recursive: true });
    const noLayers = revisions(commit(), undefined);
    expect(noLayers).toMatchObject({ error: false, json: { complete: true, warnings: expect.arrayContaining([expect.stringContaining("has no _Layers")]), totals: { before: 0, after: 0 } } });
  });

  it("summarizes a world on disk or at a revision, including the header", () => {
    const from = baseline();
    const expected = { error: false, json: { complete: true, summary: { population: 1, nested: 0, unnamed: 1, duplicateNames: 0,
      classes: { rows: [{ name: "Thing", count: 1 }] }, prefabs: { rows: [{ name: "Fixture.et", count: 1 }] } },
    header: expect.arrayContaining([expect.objectContaining({ path: expect.stringContaining("SCR_MissionHeader") })]) } };
    expect(data({ action: "summary", a: join(repo, W) })).toMatchObject(expected);
    expect(data({ action: "summary", repo, path: W })).toMatchObject(expected);
    expect(data({ action: "summary", repo, path: W, from })).toMatchObject(expected);
  });

  it("refuses mismatched modes, kinds, merge-base inputs and a path absent on both sides", () => {
    const from = baseline();
    inspect({ a: join(repo, A), b: join(repo, M) }, "same kind");
    inspect({ a: join(repo, A), repo, from, path: W }, "mixing modes");
    inspect({ repo, from, mergeBase: true }, "mergeBase");
    inspect({ repo, from }, "needs repo, path and from");
    inspect({ a: join(repo, A) }, "a and b");
    inspect({ action: "summary", a: join(repo, A), b: join(repo, A) }, "summary: a only");
    const r = revisions(from, from, `${L}/absent.layer`);
    expect(r).toMatchObject({ error: true, json: { reason: expect.stringContaining("Path absent") } });
  });

  it("returns the fixed refs refusal before touching files or processes", () => {
    vi.mocked(lstatSync).mockClear();
    vi.mocked(readdirSync).mockClear();
    const r = run({ action: "refs", repo: outside, from: "-x", path: "../invalid" });
    expect(r).toEqual({ isError: true, text: "refs needs the reference index tool, which this build does not have yet. Until then, check single references with resource_resolve." });
    for (const spy of [spawns, reads, vi.mocked(lstatSync), vi.mocked(readdirSync)]) expect(spy).not.toHaveBeenCalled();
  });
});

describe("path-omitted branch selection", () => {
  it.each(["header", "deletion", "nesting"] as const)("selects the changed world through %s", change => {
    baseline();
    const sub = `${L}/Sub/inner.layer`;
    save(sub, ent("one 1"));
    const base = commit();
    g("branch", "release");
    if (change === "header") save(M, mission(`{0000000000000001}${W.toLowerCase().replaceAll("/", "\\")}`, "new"));
    if (change === "deletion") unlinkSync(join(repo, A));
    if (change === "nesting") save(sub, ent("one 2"));
    const to = commit();
    g("switch", "-q", "release");
    save("release.txt", "release advanced");
    const from = commit();
    const r = data({ repo, from, to, mergeBase: true });
    expect(r).toMatchObject({ error: false, json: { base, from, to, changed: true, complete: true,
      totals: change === "header" ? { header: 2 } : change === "deletion" ? { filesDeleted: 1 } : { changed: 1 } } });
    expect(spawns.mock.calls.slice(2, 5).map(([, argv]) => argv?.slice(5))).toEqual([
      ["merge-base", from, to], ["ls-tree", "-r", "-t", "-l", "-z", base, "--", "Worlds", "Missions"],
      ["ls-tree", "-r", "-t", "-l", "-z", to, "--", "Worlds", "Missions"],
    ]);
  });

  it("refuses several changed worlds and keeps a warning for an unmatched World", () => {
    const from = baseline();
    save(A, ent("one 1"));
    save("Worlds/T/Other.ent", head);
    const to = commit();
    const multiple = data({ repo, from, to, mergeBase: true });
    expect(multiple).toMatchObject({ error: true, json: { reason: expect.stringMatching(/Several changed worlds:.*Other.ent.*W.ent/) } });
    save("Missions/T/alien.conf", mission("Worlds/T/Unlisted.ent"));
    const end = commit();
    const none = data({ repo, from: to, to: end, mergeBase: true });
    expect(none).toMatchObject({ error: true, json: { reason: "No changed world found", warnings: [expect.stringContaining("names a world not in this repo")] } });
  });
});

describe("incomplete reads", () => {
  it.each([
    ["parse", Buffer.from("Thing {"), "line 1"], ["EBIN", Buffer.from("EBINx"), "binary"],
    ["NUL", Buffer.from([0]), "binary"], ["UTF-8", Buffer.from([0xff, 0xff]), "invalid UTF-8"],
  ])("refuses %s on disk and in a Git blob", (_name, bytes, reason) => {
    const from = baseline();
    save(A, bytes);
    incomplete(revisions(from, undefined), A, reason);
    incomplete(revisions(from, commit()), A, reason);
  });
  it.each([["Thing {", "line 1"], ["", "usable World"], ["SCR_MissionHeader {}", "usable World"]])(
    "does not overlook invalid mission configs: %j", (body, reason) => {
      const from = baseline();
      save(M, body);
      const to = commit();
      for (const r of [revisions(from, to), data({ repo, from, to, mergeBase: true })]) incomplete(r, M, reason);
    });
  it("treats ENOENT after a successful disk listing as unreadable", () => {
    const from = baseline();
    reads.mockImplementation((path, options) => {
      if (path === join(repo, A)) throw Object.assign(new Error("listed then gone"), { code: "ENOENT" });
      return fs.readFileSync(path, options);
    });
    const r = revisions(from, undefined);
    incomplete(r, A, "listed then gone");
    expect(r.json.totals).toMatchObject({ filesDeleted: 0, removed: 0 });
  });
  it("treats a missing listed object as unreadable, not deleted", () => {
    const from = baseline();
    save(A, ent("changed 91"));
    const to = commit();
    const sha = g("rev-parse", `${to}:${A}`);
    const object = slot(`objects/${sha.slice(0, 2)}/${sha.slice(2)}`);
    spawns.mockImplementation(((exe: string, argv: string[], opts: object) => {
      if (argv.includes("cat-file") && argv.at(-1) === sha) unlinkSync(object);
      return cp.execFileSync(exe, argv, opts) as Buffer;
    }) as typeof execFileSync);
    const r = revisions(from, to);
    incomplete(r, A);
    expect(r.json.totals).toMatchObject({ filesDeleted: 0, removed: 0 });
  });
  it("treats a corrupt listed tree as incomplete", () => {
    const from = baseline();
    save(A, ent("changed 91"));
    const to = commit();
    const sha = g("rev-parse", `${to}:${L}`);
    const object = slot(`objects/${sha.slice(0, 2)}/${sha.slice(2)}`);
    chmodSync(object, 0o600);
    writeFileSync(object, "not a Git object");
    const r = revisions(from, to);
    incomplete(r, L);
    expect(r.json.totals).toMatchObject({ filesDeleted: 0, removed: 0 });
  });
  it("refuses too-large blobs from the listing without cat-file", () => {
    const from = baseline();
    spawns.mockImplementation(((exe: string, argv: string[], opts: object) => {
      const genuine = cp.execFileSync(exe, argv, opts) as Buffer;
      return argv.includes("ls-tree") && argv.at(-1) === A ? Buffer.from(genuine.toString().replace(/ +\d+\t/, " 67108865\t")) : genuine;
    }) as typeof execFileSync);
    incomplete(revisions(from, from, A), A, "64 MiB");
    expect(spawns.mock.calls.every(([, argv]) => !Array.isArray(argv) || !argv.includes("cat-file"))).toBe(true);
  });
  it("rejects a tree at a .layer path", () => {
    const from = baseline();
    unlinkSync(join(repo, A));
    save(`${A}/keep.txt`, "fixture");
    const r = revisions(from, commit());
    incomplete(r, A, "is a folder");
    expect(r.json.totals).toMatchObject({ filesDeleted: 0, removed: 0 });
  });
  it.each(["blob", "symlink"] as const)("rejects _Layers replaced by a revision %s", type => {
    const from = baseline();
    unlinkSync(join(repo, A));
    rmSync(join(repo, L), { recursive: true });
    if (type === "blob") save(L, "ordinary file");
    else {
      save("target.txt", "fixture");
      const hash = g("hash-object", "-w", "target.txt");
      g("add", "-u");
      g("update-index", "--add", "--cacheinfo", `120000,${hash},${L}`);
      g("commit", "-qm", "Fixture symlink entry");
    }
    const to = type === "symlink" ? g("rev-parse", "HEAD") : commit();
    const r = revisions(from, to);
    incomplete(r, L, "not a folder");
    expect(r.json.totals).toMatchObject({ filesDeleted: 0, removed: 0 });
  });
  it("rejects _Layers replaced by a disk file", () => {
    const from = baseline();
    unlinkSync(join(repo, A));
    rmSync(join(repo, L), { recursive: true });
    save(L, "ordinary file");
    const r = revisions(from, undefined);
    incomplete(r, L, "not a folder");
    expect(r.json.totals).toMatchObject({ filesDeleted: 0, removed: 0 });
  });
  it("requires the single-entry _Layers folder check even when there are no layer entities", () => {
    init();
    save(W, head);
    const from = commit();
    save(L, "ordinary file");
    incomplete(revisions(from, commit()), L, "not a folder");
  });
  it("rejects a nested subtree replaced by a file on disk and in a revision", () => {
    baseline();
    const sub = `${L}/Sub`;
    save(`${sub}/inner.layer`, ent());
    const from = commit();
    rmSync(join(repo, sub), { recursive: true });
    save(sub, "ordinary file");
    for (const r of [revisions(from, undefined), revisions(from, commit())]) {
      incomplete(r, sub, "not a folder");
      expect(r.json.totals).toMatchObject({ filesDeleted: 0, removed: 0 });
    }
  });
  it("rejects a non-folder explicit prefix in both directions", () => {
    const from = baseline();
    rmSync(join(repo, "Worlds", "T"), { recursive: true });
    save("Worlds/T", "ordinary file");
    const to = commit();
    for (const r of [revisions(from, to), revisions(to, from)]) {
      incomplete(r, "Worlds/T", "not a folder");
      expect(r.json.totals).toMatchObject({ filesDeleted: 0, removed: 0, filesAdded: 0, added: 0 });
    }
  });
});

describe("Git read-only boundary", () => {
  it("checks every argv, cwd and environment against the permitted shapes and keeps Git state unchanged", () => {
    const from = baseline();
    save(A, ent("delta 1"));
    const to = commit();
    const index = () => createHash("sha256").update(readFileSync(slot("index"))).digest("hex");
    const gitState = () => [g("status", "--porcelain"), index(), g("for-each-ref"), g("count-objects", "-v")];
    const before = gitState();
    const r = revisions(from, to);
    expect(r).toMatchObject({ error: false, json: { complete: true, totals: { changed: 1 } } });
    const gitDir = realpathSync.native(slot(""));
    const prefix = [`--git-dir=${gitDir}`, "--no-optional-locks", "--no-lazy-fetch", "--literal-pathspecs", "--no-replace-objects"];
    const expected: string[][] = [
      ["rev-parse", "--verify", "-q", "--end-of-options", from + "^{commit}"],
      ["rev-parse", "--verify", "-q", "--end-of-options", to + "^{commit}"],
    ];
    for (const sha of [from, to]) {
      for (const p of ["Worlds", "Worlds/T", W]) expected.push(["ls-tree", "-l", "-z", sha, "--", p]);
      expected.push(["cat-file", "blob", g("rev-parse", `${sha}:${W}`)]);
      expected.push(["ls-tree", "-l", "-z", sha, "--", L], ["ls-tree", "-r", "-t", "-l", "-z", sha, "--", L]);
      expected.push(["cat-file", "blob", g("rev-parse", `${sha}:${A}`)]);
      for (const p of ["Missions", "Missions/T"]) expected.push(["ls-tree", "-l", "-z", sha, "--", p]);
      expected.push(["ls-tree", "-r", "-t", "-l", "-z", sha, "--", "Missions/T"], ["cat-file", "blob", g("rev-parse", `${sha}:${M}`)]);
    }
    const env = Object.fromEntries(["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP"].filter(k => process.env[k] !== undefined).map(k => [k, process.env[k]]));
    Object.assign(env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" });
    expect(spawns.mock.calls.map(([, argv]) => argv)).toEqual(expected.map(args => [...prefix, ...args]));
    for (const [exe, , options] of spawns.mock.calls) {
      expect(exe).toBe(gitExe);
      expect(options).toMatchObject({ cwd: dirname(gitExe), timeout: 30000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      expect((options as { env: NodeJS.ProcessEnv }).env).toEqual(env);
    }
    expect(gitState()).toEqual(before);
  });

  it("does not create inherited Git trace files", () => {
    const from = baseline();
    const traces = ["GIT_TRACE", "GIT_TRACE2_EVENT", "GIT_TRACE_PACKET"];
    for (const k of traces) vi.stubEnv(k, join(outside, k));
    const global = join(outside, "global-trace");
    put(join(outside, ".gitconfig"), `[trace2]\n eventTarget = ${global.replaceAll("\\", "/")}\n`);
    vi.stubEnv("HOME", outside);
    const r = revisions(from, from);
    for (const path of [global, ...traces.map(k => join(outside, k))]) expect(existsSync(path), path).toBe(false);
    expect(r).toMatchObject({ error: false, json: { complete: true } });
  });

  it.runIf(windows)("proves Git for Windows honors /dev/null for the global config", () => {
    const from = baseline();
    const trace = join(outside, "positive-trace");
    put(join(outside, ".gitconfig"), `[trace2]\n eventTarget = ${trace.replaceAll("\\", "/")}\n`);
    const env: NodeJS.ProcessEnv = { ...fixtureEnv, HOME: outside };
    delete env.GIT_CONFIG_GLOBAL;
    const exec = () => cp.execFileSync(gitExe, [`--git-dir=${slot("")}`, "rev-parse", "--verify", from], { env, cwd: dirname(gitExe) });
    exec();
    expect(existsSync(trace)).toBe(true);
    unlinkSync(trace);
    env.GIT_CONFIG_GLOBAL = "/dev/null";
    exec();
    expect(existsSync(trace)).toBe(false);
  });

  it.each(["-x.layer", "a/-b.layer", "../x.layer", "C:/x.layer", "/x.layer", "x:y.layer", "*.layer", ":(glob)x.layer"])(
    "refuses path %s before spawn", path => {
      inspect({ repo, path, from: "HEAD" }, "Invalid repo-relative path");
    });
  it.each(["-x", "--output=x", "x\n"])("refuses revision syntax %j in from or to before spawn", ref => {
    inspect({ repo, path: A, from: ref, to: "HEAD" }, "Invalid Git revision");
    inspect({ repo, path: A, from: "HEAD", to: ref }, "Invalid Git revision");
  });
  it("resolves from before to and stops as soon as a revision fails", () => {
    const sha = baseline();
    const tree = g("rev-parse", "HEAD^{tree}");
    inspect({ repo, path: A, from: "unknown", to: sha }, "Not a commit: unknown", 1);
    inspect({ repo, path: A, from: sha, to: "unknown" }, "Not a commit: unknown", 2);
    inspect({ repo, path: A, from: sha, to: tree }, `Not a commit: ${tree}`, 2);
  });
  it("refuses outside paths lexically or via a junction without opening their target", ctx => {
    put(join(outside, "outside.layer"), ent());
    inspect({ a: join(outside, "outside.layer"), b: join(repo, A) }, "outside the allowed folders");
    inspect({ repo: outside, path: A, from: "HEAD" }, "outside the allowed folders");
    const alias = join(project, "link");
    linkTest(alias, outside, true, ctx);
    inspect({ a: join(alias, "outside.layer"), b: join(repo, A) }, "outside the allowed folders");
    inspect({ repo: alias, path: A, from: "HEAD" }, "outside the allowed folders");
    expect(reads).not.toHaveBeenCalled();
  });
  it("refuses a disk layer link and subfolder junction outside the allowed folders", ctx => {
    const from = baseline();
    const leaf = join(repo, B), target = join(outside, "outside.layer"), dir = join(repo, L, "Sub");
    put(target, ent());
    linkTest(dir, outside, true, ctx);
    linkTest(leaf, target, false, ctx);
    const r = revisions(from, undefined);
    incomplete(r, B, "link outside the allowed folders");
    incomplete(r, `${L}/Sub`, "link outside the allowed folders");
    expect(reads.mock.calls.map(([path]) => path)).not.toContain(target);
    expect(reads.mock.calls.map(([path]) => path)).not.toContain(leaf);
  });
  it("refuses gitdir pointers outside the allowed folders", () => {
    const from = baseline();
    renameSync(slot(""), join(outside, "store"));
    put(slot(""), `gitdir: ${join(outside, "store")}\n`);
    inspect({ repo, path: A, from }, "Git metadata path outside the allowed folders");
  });
  it("refuses a commondir pointer outside the allowed folders", () => {
    const from = baseline();
    put(slot("commondir"), outside + "\n");
    inspect({ repo, path: A, from }, "Git metadata path outside the allowed folders");
  });
  it("supports an in-scope linked worktree with an in-scope common dir", () => {
    const from = baseline();
    const linked = join(project, "linked");
    g("worktree", "add", "-qb", "linked", linked, from);
    const r = data({ repo: linked, from, to: from, path: A });
    expect(r).toMatchObject({ error: false, json: { changed: false, complete: true, totals: { before: 1, after: 1, ...zero } } });
  });
  it("refuses object alternates", () => {
    const from = baseline();
    put(slot("objects/info/alternates"), outside + "\n");
    inspect({ repo, path: A, from }, "object alternates");
  });
  it.each([
    ["[include]\npath = /not-read", "include.path"],
    ["[includeIf \"gitdir:ignore\"]\npath = /not-read", "includeif.*.path"],
    ["[diff]\norderFile = /not-read", "diff.orderfile"],
    ["[foo]\nbar = 1", "foo.bar"],
    ["[extensions]\nworktreeConfig = true", "extensions.worktreeconfig"],
    ["[core]\nfilemode = \"unclosed", "Unparsable Git config value"],
    ["[user]\nname = continued\\", "Unsupported Git config continuation"],
  ])("refuses unsafe config: %s", (lines, field) => {
    const from = baseline();
    appendFileSync(slot("config"), `\n${lines}\n`);
    inspect({ repo, path: A, from }, field);
  });
  it("accepts only the observed local config fixture keys", () => {
    const from = baseline();
    put(slot("config"), `[core]
repositoryformatversion = 0
filemode = false
bare = false
logallrefupdates = true
symlinks = false
ignorecase = true
autocrlf = false
[remote "fixture"]
url = local-placeholder
fetch = +refs/heads/*:refs/remotes/fixture/*
[branch.main]
remote = fixture
merge = refs/heads/main
[lfs]
repositoryformatversion = 0
[submodule]
active = .
[user]
name = "Fixture User"
email = fixture@example.invalid
`);
    expect(revisions(from, from, A)).toMatchObject({ error: false, json: { changed: false } });
  });
  for (const p of ["objects", "objects/fe", "refs/heads/Sub", "refs/heads/linked-file", "commondir"]) {
    it(`refuses metadata links before spawn: ${p}`, ctx => {
      const from = baseline();
      if (p === "objects" || p === "objects/fe") {
        mkdirSync(slot(p), { recursive: true });
        renameSync(slot(p), join(outside, "store"));
      }
      if (p === "refs/heads/linked-file" || p === "commondir") put(join(outside, "pointer"), "never read");
      const directory = p !== "commondir" && p !== "refs/heads/linked-file";
      linkTest(slot(p), directory ? outside : join(outside, "pointer"), directory, ctx);
      inspect({ repo, path: A, from }, `Git metadata link: ${p}`);
      expect(reads.mock.calls.map(([path]) => path)).not.toContain(slot(p));
    });
  }

  it("never discovers parent Git metadata from an inner .git or from a subfolder", () => {
    const from = baseline();
    g("branch", "outer-only", from);
    const inner = join(repo, "inner");
    mkdirSync(inner);
    inspect({ repo: inner, path: A, from: "outer-only" }, "No .git in repo");
    put(join(inner, ".git", "config"), "[core]\nrepositoryformatversion = 0\nbare = false\n");
    inspect({ repo: inner, path: A, from: "outer-only" }, "not a git repository", 1);
    expect(spawns.mock.calls[0][1]?.[0]).toBe(`--git-dir=${realpathSync.native(join(inner, ".git"))}`);
  });

  it("ignores replacement refs", () => {
    const from = baseline();
    save(A, ent("delta 4"));
    const to = commit();
    g("replace", to, from);
    expect(revisions(from, to, A)).toMatchObject({ error: false, json: { changed: true, totals: { changed: 1 } } });
  });
});

describe("Git executable resolution", () => {
  it("skips relative PATH entries and executables under allowed folders", async () => {
    vi.resetModules();
    const { resolveWorldDiffGit: fresh } = await import("../../src/tools/world-diff.js");
    put(join(project, exeName), "never run");
    vi.stubEnv("PATH", ["relative", project, dirname(gitExe)].join(delimiter));
    spawns.mockClear();
    expect(fresh([realPathOf(project)], repo)).toBe(gitExe);
    expect(spawns).not.toHaveBeenCalled();
  });

  it("refuses a PATH with no acceptable executable before spawn", async () => {
    vi.resetModules();
    const { worldDiff: fresh } = await import("../../src/tools/world-diff.js");
    const from = baseline();
    vi.stubEnv("PATH", outside);
    spawns.mockClear();
    expect(fresh(config, { repo, path: A, from })).toMatchObject({ isError: true, text: expect.stringContaining("git not found on PATH") });
    expect(spawns).not.toHaveBeenCalled();
  });

  it("skips a PATH link into an allowed root and rechecks a cached target for another repo", async ctx => {
    vi.resetModules();
    const { resolveWorldDiffGit: fresh } = await import("../../src/tools/world-diff.js");
    const linked = join(outside, "linked-bin"), dummy = join(project, "bin");
    put(join(dummy, exeName), "never run");
    linkTest(linked, dummy, true, ctx);
    vi.stubEnv("PATH", [linked, dirname(gitExe)].join(delimiter));
    spawns.mockClear();
    expect(fresh([realPathOf(project)], repo)).toBe(gitExe);
    expect(fresh([realPathOf(outside)], dummy)).toBe(gitExe);
    expect(spawns).not.toHaveBeenCalled();
  });

  it("skips an outside executable link whose real target is inside an allowed folder", async ctx => {
    vi.resetModules();
    const { resolveWorldDiffGit: fresh } = await import("../../src/tools/world-diff.js");
    const dummy = join(project, exeName);
    put(dummy, "never run");
    linkTest(join(outside, exeName), dummy, false, ctx);
    vi.stubEnv("PATH", [outside, dirname(gitExe)].join(delimiter));
    spawns.mockClear();
    expect(fresh([realPathOf(project)], repo)).toBe(gitExe);
    expect(spawns).not.toHaveBeenCalled();
  });

  it("rejects a cached executable when a later allowed root includes it", async () => {
    vi.resetModules();
    const { resolveWorldDiffGit: fresh } = await import("../../src/tools/world-diff.js");
    const dummy = join(outside, exeName);
    put(dummy, "never run");
    vi.stubEnv("PATH", [outside, dirname(gitExe)].join(delimiter));
    spawns.mockClear();
    expect(fresh([realPathOf(project)], repo)).toBe(dummy);
    expect(fresh([realPathOf(project), realPathOf(outside)], repo)).toBe(gitExe);
    expect(spawns).not.toHaveBeenCalled();
  });
});

describe("synthetic timing and isolated registration", () => {
  const checkTime = (before: string, after: string, expected: Record<string, number>, time: boolean, label: string) => {
    const a = join(repo, "a.layer"), b = join(repo, "b.layer");
    put(a, before);
    put(b, after);
    const start = performance.now();
    const r = data({ a, b });
    const ms = performance.now() - start;
    console.info(`${label}: ${ms.toFixed(1)} ms`);
    expect(r).toMatchObject({ error: false, json: { complete: true, totals: { ...zero, before: 5000, after: 5000, ...expected } } });
    if (time) expect(ms).toBeLessThan(5000);
  };
  it("compares a shuffled 5,000-entity spread with independently planted edits", () => {
    const spread = (after: boolean) => {
      const unnamed = Array.from({ length: 2000 }, (_, i) => `Thing : "Fixture.et" {\n coords ${i * 2 + (after && i < 50 ? 0.4 : 0)} 0 0\n}\n`);
      const named = Array.from({ length: 1000 }, (_, i) => `Named ${after && i < 10 ? "Rename" : "Name"}${i} {\n ID ${i}\n value ${after && i < 30 ? 2 : 1}\n}\n`);
      const group = Array.from({ length: 500 }, (_, i) => `Group${i} { coords ${i * 2} 0 0 }\n`);
      const kids = Array.from({ length: 1500 }, (_, i) => `Child Child${i} { coords ${i * 2} 0 0 }\n`);
      for (let i = 0; i < 20 && after; i++) unnamed[1999 - i] = `Added ${i} {}`;
      const lines = (a: string[]) => (after ? a.reverse() : a).join("\n");
      named[999] = `Named Name999 {\n ID 999\n {\n${lines(kids)}\n }\n}\n`;
      return lines(unnamed) + lines(named) + `$grp Thing : "Group.et" {\n${lines(group)}\n}`;
    };
    checkTime(spread(false), spread(true), { moved: 50, added: 20, removed: 20, changed: 30, renamed: 10 }, true, "Spread");
  });
  it.each([5, 5000])("pairs 5,000 coincident entities with %i property edits", edits => {
    const old = Array.from({ length: 5000 }, (_, i) => ent(`value ${i}`)).join("");
    const fresh = Array.from({ length: 5000 }, (_, i) => ent(`value ${i < edits ? i + 5000 : i}`)).reverse().join("");
    checkTime(old, fresh, { changed: edits }, edits === 5000, `Coincident ${edits}`);
  });
  it("lists the tool in all, excludes it from named presets and profiles, and runs on isolated W2", async () => {
    const path = join(repo, "offline.layer");
    put(path, ent());
    expect(TOOL_TABLE).toContainEqual(expect.objectContaining({ name: "world_diff", lane: "none" }));
    expect(PROFILE_TOOLS.map(t => t.name)).not.toContain("world_diff");
    for (const preset of Object.values(TOOLSETS)) expect(preset).not.toContain("world_diff");
    const server = new McpServer({ name: "fixture", version: "0" });
    registerTools(server, { ...config, workbenchPort: 1, workbenchHost: "127.0.0.1", gamePath: outside, dataDir: outside,
      patternsDir: outside, lane: "W2", toolset: resolveToolset({ ENFUSION_TOOLSET: "all" }) });
    const client = new Client({ name: "fixture", version: "0" });
    const [l, r] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(l), client.connect(r)]);
    try {
      expect((await client.listTools()).tools.map(t => t.name)).toContain("world_diff");
      const result = await client.callTool({ name: "world_diff", arguments: { a: path, b: path } });
      expect(result.content).toEqual([expect.objectContaining({ text: expect.stringContaining("No changes") })]);
      expect(result.isError).not.toBe(true);
    } finally { await client.close(); }
  });
});
