import { afterEach, expect, it, vi } from "vitest";
import { dirname, join, relative, resolve } from "node:path";
import type { Config } from "../../src/config.js";
import type { CoalitionRoots } from "../../src/utils/coalition-paths.js";
import { CRF_GUID, LOBBY_GUID } from "../../src/utils/coalition-paths.js";
import { parseScript, pureCallMatches, qaLint, readQaDependencies, type QaArgs, type QaInventory, type QaReaders } from "../../src/coalition/qa-lint.js";
import { QA_PURE_CALLS } from "../../src/coalition/qa-rules.js";
import { formatQaLint } from "../../src/tools/mission-qa-lint.js";

const guard = vi.hoisted(() => {
  vi.resetModules();
  return { root: "", violations: [] as string[], reads: [] as string[], opened: [] as string[], listed: [] as string[], denied: new Set<string>() };
});
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const blocked = (operation: string): never => {
    guard.violations.push(operation);
    throw new Error(`Guard blocked ${operation}`);
  };
  const checkPath = (name: string, path: unknown) => {
    if (!guard.root) return;
    const rel = typeof path === "string" ? relative(guard.root, resolve(path)) : "..";
    if (rel.startsWith("..") || /^(?:open|createWriteStream)/.test(name)) blocked(`${name} ${String(path)}`);
    guard.reads.push(rel);
  };
  const checks = Object.fromEntries(Object.entries(fs).flatMap(([name, fn]) => {
    if (typeof fn !== "function") return [];
    if (/^(?:write|append|mkdir|rmdir|rm|unlink|rename|copy|cp|symlink|link|truncate|chmod|chown|lchmod|lchown|utimes|lutimes|mkdtemp)/.test(name)) {
      return [[name, (...a: unknown[]) => guard.root ? blocked(name) : Reflect.apply(fn, fs, a)]];
    }
    if (/^(?:exists|readFile|readdir|readlink|realpath|stat|lstat|access|open|opendir|createReadStream|createWriteStream)/.test(name)) {
      return [[name, (...a: unknown[]) => {
        checkPath(name, a[0]);
        if (guard.root && name === "readFileSync") guard.opened.push(relative(guard.root, a[0] as string));
        if (guard.root && name === "readdirSync") guard.listed.push(relative(guard.root, a[0] as string));
        if (guard.root && (name === "readFileSync" || name === "readdirSync") && guard.denied.has(relative(guard.root, a[0] as string))) {
          throw new Error("Fixture read refused");
        }
        return Reflect.apply(fn, fs, a);
      }]];
    }
    return [];
  }));
  Object.assign(checks.realpathSync, { native: (path: string) => {
    checkPath("realpathSync.native", path);
    return fs.realpathSync.native(path);
  } });
  return { ...fs, ...checks };
});
vi.mock("../../src/utils/game-paths.js", () => ({
  findGproj: (root: string) => mockedFs.existsSync(join(root, "addon.gproj")) ? join(root, "addon.gproj") : null,
  myGamesDir: () => guard.root,
}));
vi.mock("node:child_process", async (original) => {
  const child = await original<typeof import("node:child_process")>();
  const block = (fn: (...a: never[]) => unknown) => (...a: never[]) => {
    if (guard.root) {
      guard.violations.push("process start");
      throw new Error("Guard blocked process start");
    }
    return fn(...a);
  };
  return { ...child, execFileSync: block(child.execFileSync), execSync: block(child.execSync), spawn: block(child.spawn),
    spawnSync: block(child.spawnSync), exec: block(child.exec), execFile: block(child.execFile), fork: block(child.fork) };
});

const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
const { execFileSync } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
const mockedFs = await import("node:fs");
const slice: NonNullable<ReturnType<QaReaders["apiClass"]>>[] =
  JSON.parse(fs.readFileSync(new URL("./fixtures/qa-api-1.9.0.37.json", import.meta.url), "utf8"));
const indexed: QaReaders["apiClass"] = (_config, name) => slice.find((c) => c.name === name);
const parent = resolve(".worktrees", "qa-fixtures");
const rootsToRemove: string[] = [];
const id = /^[0-9a-f]{40}$/;
const releaseRef = "refs/remotes/origin/release";
const cmd = (repo: string, ...argv: string[]) => execFileSync("git", ["-C", repo, ...argv], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
const write = (repo: string, path: string, content: string | Buffer) => {
  fs.mkdirSync(dirname(join(repo, path)), { recursive: true });
  fs.writeFileSync(join(repo, path), content);
};
const descriptor = (guid: string) => `GameProject {\n GUID "${guid}"\n}\n`;
const sample = (body: string) => `class Fixture {\n void Run() {\n ${body}\n }\n}\n`;
const commit = (repo: string) => {
  cmd(repo, "add", "-A");
  cmd(repo, "-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-qm", "fixture");
  return cmd(repo, "rev-parse", "HEAD");
};
function makeFixture() {
  fs.mkdirSync(parent, { recursive: true });
  const dir = fs.mkdtempSync(join(parent, "run-"));
  rootsToRemove.push(dir);
  const crf = join(dir, "CRF"), lobby = join(dir, "Lobby");
  for (const [i, root] of [crf, lobby].entries()) {
    fs.mkdirSync(root);
    cmd(root, "init", "-qb", "mission");
    cmd(root, "config", "user.email", "test@example.invalid");
    cmd(root, "config", "user.name", "Fixture");
    cmd(root, "config", "core.autocrlf", "false");
    write(root, "addon.gproj", descriptor(String(i + 1).repeat(16)));
    if (root === lobby) write(root, "LobbyMarker.c", "class LobbyMarker {}\n");
    commit(root);
  }
  const first = cmd(crf, "rev-parse", "HEAD");
  const base = commit(crf);
  cmd(crf, "update-ref", releaseRef, base);
  const roots = { crf: { root: crf, tier: "trusted" }, lobby: { root: lobby, tier: "trusted" } } as CoalitionRoots;
  const readers: QaReaders = {
    roots: () => roots,
    hasGit: (p) => mockedFs.existsSync(join(p, ".git")),
    game: () => ({ paths: ["VanillaMarker.c"], text: (p) => p === "VanillaMarker.c" ? "class VanillaMarker {}" : undefined,
      resources: () => new Map(), completeResourceIndex: true }),
    apiClass: () => undefined,
    dependencies: () => new Map(),
    git: (file, argv, options) => {
      expect(file).toBe("git");
      expect(argv.slice(0, 7)).toEqual(["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never"]);
      expect(options).toMatchObject({
        windowsHide: true, env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_NO_REPLACE_OBJECTS: "1",
          GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_LITERAL_PATHSPECS: "1" },
      });
      const a = argv.slice(7);
      if (a[0] === "--version") expect(a).toEqual(["--version"]);
      else {
        expect(a[0]).toBe("-C");
        expect([crf, lobby]).toContain(a[1]);
        const [sub, ...rest] = a.slice(2);
        expect(["rev-parse", "merge-base", "rev-list", "log", "ls-tree", "cat-file", "diff-tree", "diff", "for-each-ref"]).toContain(sub);
        if (sub === "for-each-ref") expect(rest).toEqual(["--format=%(refname) %(objectname)", "refs/heads/release", "refs/remotes/*/release"]);
        if (sub === "cat-file") {
          expect(rest).toEqual(["--batch"]);
          expect(String(options?.input).trim().split("\n").every((s) => id.test(s))).toBe(true);
        }
        if (sub === "merge-base") expect(rest.every((s) => id.test(s))).toBe(true);
        if (["rev-list", "log", "ls-tree"].includes(sub)) expect(rest.at(-1)).toMatch(id);
        if (sub === "diff" || sub === "diff-tree") {
          expect(rest).toContain("--no-ext-diff");
          expect(rest).toContain("--no-textconv");
          expect(rest.filter((s) => id.test(s))).toHaveLength(2);
        }
      }
      return execFileSync(file, argv, options) as Buffer;
    },
  };
  const lint = async (args: QaArgs = {}, config = {} as Config, inventory?: QaInventory) => {
    guard.root = dir;
    guard.violations = [];
    guard.reads = [];
    guard.opened = [];
    guard.listed = [];
    try { return await qaLint(config, args, readers, inventory); }
    finally {
      guard.root = "";
      if (guard.violations.length) throw new Error(`Guard blocked ${guard.violations.join(", ")}`);
    }
  };
  return { dir, crf, lobby, roots, readers, first, base, lint };
}
afterEach(() => {
  guard.denied.clear();
  vi.unstubAllEnvs();
  for (const dir of rootsToRemove.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it("inventories sibling calls after an unresolved edge without changing the baseline result", async () => {
  const fx = makeFixture();
  fx.readers.apiClass = (_config, name) => name === "System"
    ? { name, parents: [], staticMethods: [{ name: "GetTickCount", returnType: "int", signature: "int GetTickCount()" }] } : undefined;
  write(fx.crf, "Timer.c", `class Timer {
    void Start() { CallLater(Tick, 2000, true); }
    void Tick() { Unknown(); System.GetTickCount(); Helper(); Helper(); }
    void Helper() { System.GetTickCount(); }
  }`);
  commit(fx.crf);
  const inventory: QaInventory = [];
  const result = await fx.lint({}, {} as Config, inventory);
  expect(result).toEqual(await fx.lint());
  expect(result).toMatchObject({ coverage: { Q3c: { reasons: [expect.stringContaining("unresolved call CallLater")] } } });
  expect(inventory).toMatchObject([{ target: "Tick", calls: [
    { call: "Unknown", where: { line: 3 }, unresolved: true },
    { call: "System.GetTickCount", owner: "System", overloads: [{ signature: "int GetTickCount()", explicitOut: [] }] },
    { from: "Timer.Helper", call: "System.GetTickCount", owner: "System" },
  ] }]);
});

it("admits only the recorded overloads with the same writes", () => {
  for (const row of QA_PURE_CALLS) expect(pureCallMatches(row, indexed({} as Config, row.owner)), `${row.owner}.${row.name}`).toBe(true);
  const row = QA_PURE_CALLS.find((item) => item.owner === "array" && item.name === "Count")!;
  const original = indexed({} as Config, "array")!;
  const overload = { name: "Count", returnType: "int", signature: "int Count(out int n)", params: [{ name: "n", type: "out int", defaultValue: "" }] };
  const cls = { ...original, methods: [...original.methods!, overload] };
  expect(pureCallMatches(row, cls)).toBe(false);
  expect(pureCallMatches({ ...row, signatures: [...row.signatures, overload.signature] }, cls)).toBe(false);
});

it("requires RemoveOrdered behavioral text without admitting other removal rows", () => {
  const row = QA_PURE_CALLS.find((entry) => entry.name === "RemoveOrdered")!;
  const cls = indexed({} as Config, "array")!;
  const method = cls.methods!.find((entry) => entry.name === row.name)!;
  for (const [description, admitted] of [[method.description, true], [undefined, false], ["Returns the current index.", false]] as const) {
    expect(pureCallMatches(row, { ...cls, methods: [{ ...method, description }] })).toBe(admitted);
  }
  expect(pureCallMatches({ ...row, owner: "map" }, { name: "map", parents: [], methods: [method] })).toBe(false);
  expect(QA_PURE_CALLS.some((entry) => entry.owner === "map" && entry.name === "Remove")).toBe(false);
});

it("pins the fork point, handles literal paths, and separates findings from refusals", async () => {
  const fx = makeFixture();
  write(fx.crf, "-literal.c", sample('Print("message");\n // Print("ignored");\n string s = "Print(ignored)";\n PrintFormat("%1", 2);'));
  const head = commit(fx.crf);
  const stat = () => fs.readdirSync(join(fx.crf, ".git"), { recursive: true }).map((p) => {
    const s = fs.statSync(join(fx.crf, ".git", String(p)));
    return [p, s.size, s.mtimeMs];
  });
  const before = stat();
  const result = await fx.lint();
  expect(stat()).toEqual(before);
  expect(result.isError).toBe(false);
  if (result.isError) throw new Error(result.error);
  expect(result.header).toMatchObject({ base: fx.base, head });
  expect(result.clean).toBe(false);
  expect(result.findings.filter((f) => f.rule === "Q1" && !f.summary).map((f) => f.line)).toEqual([3, 6]);
  expect(result.coverage["Q5 PR"].state).toBe("not run (optional input absent)");
  expect(JSON.parse(formatQaLint(result, "json")).findings).toHaveLength(result.findings.length);
  expect(formatQaLint(result, "markdown")).toMatch(/^- FAIL Q1 -literal\.c:3: /m);
  for (const base of [head, fx.first, commit(fx.crf)]) {
    expect(await fx.lint({ head, base })).toMatchObject({ isError: true, error: expect.stringContaining(`Expected base ${fx.base} from ${releaseRef}`) });
  }
});

it("handles stale, tied, newer and diverging lower-priority release fork points", async () => {
  const fx = makeFixture();
  cmd(fx.crf, "update-ref", "refs/heads/release", fx.first);
  const later = commit(fx.crf);
  const stale = await fx.lint({ head: later });
  expect(stale).toMatchObject({ isError: false, header: { freshness: "relative to local release refs",
    refs: [{ sha: fx.base }, { name: "refs/heads/release", sha: fx.first, point: fx.first, stale: true }] } });
  cmd(fx.crf, "update-ref", "refs/heads/release", fx.base);
  expect(await fx.lint({ head: later })).toMatchObject({ isError: false });
  cmd(fx.crf, "update-ref", "refs/heads/release", later);
  expect(await fx.lint({ head: later })).toMatchObject({ isError: true, error: expect.stringContaining(later) });
  cmd(fx.crf, "switch", "--detach", fx.first);
  write(fx.crf, "branch.txt", "disjoint");
  const side = commit(fx.crf);
  cmd(fx.crf, "update-ref", "refs/heads/release", side);
  cmd(fx.crf, "switch", "--detach", later);
  cmd(fx.crf, "merge", "--no-ff", "--no-edit", side);
  expect(await fx.lint()).toMatchObject({ isError: true, error: expect.stringContaining(`refs/heads/release forks at ${side}`) });
});

it("refuses no-release without an assertion and cannot call an unverified empty comparison clean", async () => {
  const fx = makeFixture();
  cmd(fx.crf, "update-ref", "-d", releaseRef);
  expect(await fx.lint()).toMatchObject({ isError: true, error: expect.stringContaining("base is required") });
  expect(await fx.lint({ base: fx.base })).toMatchObject({ isError: false, clean: false, header: { freshness: "base freshness unverified" } });
});

it("accepts first-parent merges, rejects merged side commits, and refuses a missing corpus parent", async () => {
  const fx = makeFixture();
  cmd(fx.crf, "switch", "-c", "side");
  write(fx.crf, "side.c", sample('Print("survives");'));
  const side = commit(fx.crf);
  commit(fx.crf);
  cmd(fx.crf, "switch", "mission");
  cmd(fx.crf, "merge", "--no-ff", "--no-edit", "side");
  const head = cmd(fx.crf, "rev-parse", "HEAD");
  cmd(fx.crf, "update-ref", releaseRef, head);
  expect(await fx.lint({ head, base: `${head}^1` })).toMatchObject({ isError: false, header: { base: fx.base },
    findings: expect.arrayContaining([expect.objectContaining({ rule: "Q1", file: "side.c", line: 3 })]) });
  expect(await fx.lint({ head: side })).toMatchObject({ isError: true, error: expect.stringContaining("merged side branch") });
  write(fx.crf, ".git/shallow", `${head}\n`);
  expect(await fx.lint({ head })).toMatchObject({ isError: true, error: expect.stringContaining("Cannot read the first parent") });
});

it("refuses invalid revisions and data-only CRF before Git; data-only Lobby is incomplete", async () => {
  const fx = makeFixture();
  const runner = vi.spyOn(fx.readers, "git");
  for (const head of ["-x", "HEAD..main", "HEAD:path", "has space", "HEAD%"]) {
    expect(await fx.lint({ head })).toMatchObject({ isError: true, error: expect.stringContaining("syntax") });
  }
  expect(await fx.lint({ source: "workshop" })).toMatchObject({ isError: true });
  fx.roots.crf.tier = "data-only";
  expect(await fx.lint()).toMatchObject({ isError: true, error: expect.stringContaining("trusted git clone") });
  expect(runner).not.toHaveBeenCalled();
  fx.roots.crf.tier = "trusted";
  fx.roots.lobby.tier = "data-only";
  expect(await fx.lint()).toMatchObject({ isError: false, clean: false, coverage: { Q4: { state: "incomplete" }, Q6: { state: "incomplete" } } });
});

it("refuses a missing commit and marks only consumers of an unreadable script incomplete", async () => {
  const fx = makeFixture();
  expect(await fx.lint({ head: "not-here" })).toMatchObject({ isError: true, error: expect.stringContaining("Cannot resolve commit") });
  expect(await fx.lint({ base: "not-here" })).toMatchObject({ isError: true, error: expect.stringContaining("Cannot resolve commit") });
  write(fx.crf, "bad.c", Buffer.from([0xff]));
  write(fx.crf, "good.c", sample('Print("still found");'));
  commit(fx.crf);
  const result = await fx.lint();
  expect(result).toMatchObject({ isError: false, clean: false,
    coverage: { Q1: { state: "incomplete" }, Q8: { state: "not applicable" } },
    findings: expect.arrayContaining([expect.objectContaining({ rule: "Q1", file: "good.c", line: 3 })]) });
  for (const format of ["json", "markdown"] as const) {
    const body = formatQaLint(result, format);
    expect(body).toContain("good.c");
    expect(body).toContain("Invalid UTF-8 in bad.c");
  }
  const tree = cmd(fx.crf, "rev-parse", "HEAD^{tree}");
  fs.unlinkSync(join(fx.crf, ".git", "objects", tree.slice(0, 2), tree.slice(2)));
  expect(await fx.lint()).toMatchObject({ isError: true, error: expect.stringContaining(`Cannot list commit tree`) });
});

it("fails the guard when its reader attempts a write inside the lint call", async () => {
  const fx = makeFixture();
  fx.readers.hasGit = (root) => {
    mockedFs.writeFileSync(join(root, "must-not-exist"), "blocked");
    return true;
  };
  await expect(fx.lint()).rejects.toThrow("Guard blocked writeFileSync");
  expect(fs.existsSync(join(fx.crf, "must-not-exist"))).toBe(false);
});

it("does not count inherited log shadows and distinguishes wrapper effects from names", async () => {
  const fx = makeFixture();
  fx.readers.apiClass = indexed;
  write(fx.crf, "Parent.c", "class Parent {\n void Print(string msg) {}\n}\n");
  const base = commit(fx.crf);
  cmd(fx.crf, "update-ref", releaseRef, base);
  write(fx.crf, "Effects.c", `class Derived : Parent {
 void Quiet() { Print("local"); }
}
class FixtureDeleter {
 int m_state; ScriptCallQueue queue;
 void Setup() {
  queue.CallLater(Trace, 1000, true);
  queue.CallLater(LogGameplay, 1000, true);
  queue.CallLater(Unknown, 1000, true);
  Trace();
  LogGameplay();
 }
 void Trace() { Print("diagnostics"); }
 void LogGameplay() { m_state++; }
}
`);
  commit(fx.crf);
  const r = await fx.lint();
  if (r.isError) throw new Error(r.error);
  expect(r.findings.filter((f) => f.rule === "Q1" && !f.summary).map((f) => f.line)).toEqual([13]);
  expect(r.findings.filter((f) => f.rule === "Q3c").map((f) => f.line)).toEqual([7]);
  expect(r.findings.filter((f) => f.rule === "Q7").map((f) => f.line)).toEqual([10, 13]);
  expect(r.coverage.Q3c).toMatchObject({ state: "incomplete", reasons: [expect.stringContaining("Unknown")] });
});

it("reports fast timers, all four frame callbacks and a changed helper edge", async () => {
  const fx = makeFixture();
  write(fx.crf, "Action.c", `class Demo {
 static const int DELAY = 500;
 override protected void EOnFrame() {}
 override void EOnPostFrame() {}
 override void EOnFixedFrame() {}
 override void EOnPostFixedFrame() {}
 void Setup() {
  SetEventMask(EntityEvent.INIT | EntityEvent.FRAME);
  CallLater(Tick, DELAY, true);
  CallLater(Tick, UNKNOWN, true);
 }
 void Tick() {}
 bool CanBeShownScript() {
  return Helper() != "";
 }
 string Helper() {
  return "value" + "suffix";
 }
}
`);
  commit(fx.crf);
  const r = await fx.lint();
  if (r.isError) throw new Error(r.error);
  expect(r.findings.filter((f) => f.rule === "Q2a").map((f) => f.line)).toEqual([3, 4, 5, 6, 8]);
  expect(r.findings.find((f) => f.rule === "Q2b" && f.level === "FAIL")).toMatchObject({ line: 9, text: expect.stringContaining("500 ms") });
  expect(r.coverage.Q2b.state).toBe("incomplete");
  expect(r.findings.find((f) => f.rule === "Q2c")).toMatchObject({ line: 14, context: [{ file: "Action.c", rev: "head", line: 17 }] });
});

const putMeta = (root: string, file: string, guid: string, name = file) => write(root, `${file}.meta`, `MetaFileClass {\n Name "{${guid}}${name}"\n}\n`);

it("attributes a removed rationale and deleted metadata to their pinned revisions", async () => {
  const fx = makeFixture();
  write(fx.crf, "Base.c", "class Framework {}\n");
  write(fx.crf, "Override.c", "// Why modded: this explains the override\nmodded class Framework {}\n");
  write(fx.crf, "Kept.et", "GenericEntity {}\n");
  putMeta(fx.crf, "Kept.et", "3333333333333333");
  const base = commit(fx.crf);
  cmd(fx.crf, "update-ref", releaseRef, base);
  write(fx.crf, "Override.c", "modded class Framework {}\n");
  fs.unlinkSync(join(fx.crf, "Kept.et.meta"));
  commit(fx.crf);
  const r = await fx.lint();
  if (r.isError) throw new Error(r.error);
  expect(r.findings).toEqual(expect.arrayContaining([
    expect.objectContaining({ rule: "Q4", file: "Override.c", level: "FAIL", line: 1, rev: "head",
      context: [{ file: "Override.c", line: 1, rev: "base" }] }),
    expect.objectContaining({ rule: "Q6", file: "Kept.et.meta", line: 2, rev: "base", context: [{ file: "Kept.et", line: 1, rev: "head" }] }),
  ]));
});

it("only calls an old GUID dangling when the new metadata is independently backed by the pinned resource", async () => {
  const fx = makeFixture();
  write(fx.crf, "Kept.et", "GenericEntity {}\n");
  putMeta(fx.crf, "Kept.et", "3333333333333333");
  write(fx.crf, "Old.layer", 'GenericEntity Old : "{3333333333333333}Kept.et" {}\n');
  const base = commit(fx.crf);
  cmd(fx.crf, "update-ref", releaseRef, base);
  putMeta(fx.crf, "Kept.et", "4444444444444444");
  write(fx.crf, "Refs.c", `const string WRONG = "{4444444444444444}Other.et";\n`);
  commit(fx.crf);
  const first = await fx.lint();
  if (first.isError) throw new Error(first.error);
  expect(first.findings.filter((f) => f.rule === "Q6")).toMatchObject([
    { file: "Refs.c", line: 1, text: "4444444444444444 names Kept.et, not Other.et." },
    { file: "Kept.et.meta", line: 2, text: "Dangling GUID 3333333333333333 for Kept.et.",
      context: [{ file: "Old.layer", line: 1, rev: "head" }] },
  ]);
  putMeta(fx.crf, "Kept.et", "4444444444444444", "Other.et");
  commit(fx.crf);
  const mismatch = await fx.lint();
  expect(mismatch).toMatchObject({ isError: false, clean: false, coverage: { Q6: { state: "incomplete" } }, findings: [] });
});

it.each([
  ["unreadable ref before candidate", "A.layer", "Unreadable blob A.layer."],
  ["unreadable ref after candidate", "Z.layer", "Unreadable blob Z.layer."],
  ["late deleted metadata gap", "Deleted.et.meta", "Deleted.et.meta: deleted metadata has no Name."],
  ["unchanged malformed CRF identity", "", "identity of Broken.meta is unreadable or malformed in CRF"],
  ["unchanged malformed Lobby identity", "", "identity of Broken.meta is unreadable or malformed in Lobby"],
  ["vanilla GUID at another path", "", ""],
  ["vanilla resource read throws", "", ""],
  ["complete evidence", "", ""],
])("decides vanilla-only dangling references after all Q6 checks: %s", async (scenario, file, cause) => {
  const fx = makeFixture();
  const guid = "3333333333333333";
  write(fx.crf, "Kept.et", "GenericEntity {}");
  putMeta(fx.crf, "Kept.et", guid);
  write(fx.crf, "Old.layer", `GenericEntity Old : "{${guid}}Kept.et" {}\n`);
  if (scenario === "late deleted metadata gap") {
    write(fx.crf, "Deleted.et", "GenericEntity {}");
    write(fx.crf, file, "no identity");
  }
  if (scenario === "unchanged malformed CRF identity") write(fx.crf, "Broken.meta", "no identity");
  if (scenario === "unchanged malformed Lobby identity") {
    write(fx.lobby, "Broken.meta", "no identity");
    commit(fx.lobby);
  }
  const base = commit(fx.crf);
  cmd(fx.crf, "update-ref", releaseRef, base);
  putMeta(fx.crf, "Kept.et", "4444444444444444");
  if (scenario === "late deleted metadata gap") fs.unlinkSync(join(fx.crf, file));
  else if (file) write(fx.crf, file, "GenericEntity Unreadable {}");
  const head = commit(fx.crf);
  if (file.endsWith(".layer")) {
    const blob = cmd(fx.crf, "rev-parse", `${head}:${file}`);
    fs.unlinkSync(join(fx.crf, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
  }
  const game = fx.readers.game;
  if (scenario.startsWith("vanilla")) fx.readers.game = (...args) => ({
    ...game(...args)!,
    resources: () => {
      if (scenario === "vanilla resource read throws") throw new Error("Index fixture read refused");
      return new Map([[guid, ["Other.et"]]]);
    },
  });
  const result = await fx.lint();
  if (result.isError) throw new Error(result.error);
  const q6 = result.findings.filter((f) => f.rule === "Q6");
  if (scenario === "complete evidence") {
    expect(result.coverage.Q6).toEqual({ state: "checked", reasons: [] });
    expect(q6).toMatchObject([{ level: "FAIL", file: "Kept.et.meta", line: 2, rev: "head",
      text: `Dangling GUID ${guid} for Kept.et.`, context: [{ file: "Old.layer", line: 1, rev: "head" }] }]);
  } else {
    expect(q6).toEqual([]);
    const reason = cause
      ? `Kept.et.meta:2 (referenced at Old.layer:1): cannot verify ${guid} for Kept.et: ${cause}`
      : `Old.layer:1: game pak resource index cannot verify ${guid} for Kept.et.`;
    expect(result.coverage.Q6).toEqual({ state: "incomplete", reasons: file ? [cause, reason] : [reason] });
  }
});

it("uses the literal object-only name and ignores local Git helpers and replacements", async () => {
  const fx = makeFixture();
  const pipe = (argv: string[], input: string) =>
    execFileSync("git", ["-C", fx.crf, ...argv], { encoding: "utf8", input, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] }).trim();
  write(fx.crf, ".gitattributes", "*.c diff=marker\n");
  write(fx.crf, "Marked.c", sample("return;"));
  const base = commit(fx.crf);
  cmd(fx.crf, "update-ref", releaseRef, base);
  write(fx.crf, ".git/marker.sh", "#!/bin/sh\n: > .git/marker-ran\n");
  write(fx.crf, ".git/hooks/post-index-change", "#!/bin/sh\n: > .git/marker-ran\n");
  cmd(fx.crf, "config", "core.fsmonitor", ".git/marker.sh");
  cmd(fx.crf, "config", "diff.external", ".git/marker.sh");
  cmd(fx.crf, "config", "diff.marker.textconv", ".git/marker.sh");
  const blob = pipe(["hash-object", "-w", "--stdin"], sample('Print("old snapshot");'));
  const replacement = pipe(["hash-object", "-w", "--stdin"], sample("return;"));
  const entries = cmd(fx.crf, "ls-tree", base).split(/\r?\n/).filter((l) => !l.endsWith("\tMarked.c"));
  const changed = pipe(["hash-object", "-w", "--stdin"], sample('Print("changed hunk");'));
  const tree = pipe(["mktree", "-z"], `${entries.join("\0")}\0`
    + `100644 blob ${blob}\t:(glob)*.c\0` + `100644 blob ${changed}\tMarked.c\0`);
  const head = pipe(["commit-tree", tree, "-p", base], "object-only filename");
  cmd(fx.crf, "replace", blob, replacement);
  const r = await fx.lint({ head });
  expect(r).toMatchObject({ isError: false, findings: expect.arrayContaining([
    expect.objectContaining({ file: ":(glob)*.c", rule: "Q1" }),
    expect.objectContaining({ file: "Marked.c", rule: "Q1", line: 3 }),
  ]) });
  expect(fs.existsSync(join(fx.crf, ".git/marker-ran"))).toBe(false);
});

it("treats a missing promisor script as incomplete without a transport", async () => {
  const fx = makeFixture();
  write(fx.crf, "Missing.c", sample("return;"));
  const head = commit(fx.crf);
  const blob = cmd(fx.crf, "rev-parse", `${head}:Missing.c`);
  fs.unlinkSync(join(fx.crf, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
  cmd(fx.crf, "config", "remote.unavailable.url", "https://invalid.invalid/not-a-repository");
  cmd(fx.crf, "config", "remote.unavailable.promisor", "true");
  const r = await fx.lint({ head });
  expect(r).toMatchObject({ isError: false, clean: false, coverage: { Q1: {
    state: "incomplete", reasons: [expect.stringContaining("Unreadable blob Missing.c")],
  } } });
});

const world = "Worlds/Test/Mission.ent";
const init = "Worlds/Test/Mission_Layers/_INIT.layer";
const lobbyEt = "Prefabs/!Systems/!Lobby/COA_Lobby.et";
const lobbyMeta = "3333333333333333";
const model = "Models/Fixture.xob";

function cleanWorld(fx: ReturnType<typeof makeFixture>) {
  write(fx.lobby, lobbyEt, "GenericEntity {}\n");
  putMeta(fx.lobby, lobbyEt, lobbyMeta);
  commit(fx.lobby);
  write(fx.crf, world, "SubScene {}\n");
  putMeta(fx.crf, world, "5555555555555555");
  write(fx.crf, init, `GenericEntity Lobby : "{${lobbyMeta}}${lobbyEt}" {\n}\n`);
  write(fx.crf, model, Buffer.alloc(0));
  putMeta(fx.crf, model, "6666666666666666");
}

it("returns clean with a report-only incomplete corpus and an informational model row", async () => {
  const fx = makeFixture();
  cleanWorld(fx);
  commit(fx.crf);
  const r = await fx.lint();
  expect(r).toMatchObject({ isError: false, clean: true, coverage: {
    Q6: { state: "checked" }, Q9: { state: "incomplete" }, "Q5 PR": { state: "not run (optional input absent)" },
  }, findings: expect.arrayContaining([expect.objectContaining({ rule: "Q8", file: model, level: "INFO" })]) });
  expect(await fx.lint({ prText: "No numeric assets here" })).toMatchObject({ clean: false, coverage: { "Q5 PR": { state: "incomplete" } } });
});

it("attributes an unchanged load query to the new layer placement and reports a layer deletion separately", async () => {
  const fx = makeFixture();
  cleanWorld(fx);
  write(fx.crf, "Placed.c", "class Placed {\n void EOnInit() { QueryEntitiesBySphere(); }\n}\n");
  write(fx.crf, "Worlds/Test/Mission_Layers/Old.layer", "GenericEntity Former {}\n");
  const base = commit(fx.crf);
  cmd(fx.crf, "update-ref", releaseRef, base);
  const props = "Worlds/Test/Mission_Layers/Props.layer";
  write(fx.crf, props, "Placed NewPlacement {}\n");
  fs.unlinkSync(join(fx.crf, "Worlds/Test/Mission_Layers/Old.layer"));
  commit(fx.crf);
  const r = await fx.lint({ world });
  expect(r).toMatchObject({ isError: false, findings: expect.arrayContaining([
    expect.objectContaining({ rule: "Q7", level: "WARN", file: props, line: 1, context: [{ file: "Placed.c", line: 2, rev: "head" }] }),
    expect.objectContaining({ rule: "Q7", level: "INFO", text: "layer removed", rev: "base" }),
  ]) });
});

it("does not read working-tree replacements or an untracked prefab ancestor", async () => {
  const fx = makeFixture();
  const prefab = "Committed.et";
  write(fx.crf, prefab, `GenericEntity : "{7777777777777777}Untracked.et" {\n}\n`);
  putMeta(fx.crf, prefab, "8888888888888888");
  const head = commit(fx.crf);
  write(fx.crf, prefab, "GenericEntity {}\n");
  write(fx.crf, "Untracked.et", "GenericEntity {}\n");
  const run = fx.readers.git;
  let resolved = false;
  fx.readers.git = (bin, argv, options) => {
    if (argv.includes("HEAD^{commit}") && argv.includes(fx.crf)) {
      if (resolved) return Buffer.from(fx.base + "\n");
      resolved = true;
    }
    return run(bin, argv, options);
  };
  const r = await fx.lint();
  expect(r).toMatchObject({ isError: false, header: { head }, coverage: { Q8: {
    state: "incomplete", reasons: [expect.stringContaining("Untracked.et")],
  } } });
});

it("a missing historical corpus layer does not count as a missing current mission layer", async () => {
  const fx = makeFixture();
  cleanWorld(fx);
  write(fx.crf, "Worlds/Test/Old.ent", "SubScene {}\n");
  write(fx.crf, "Worlds/Test/Old_Layers/_INIT.layer", `GenericEntity OldLobby : "{${lobbyMeta}}${lobbyEt}" {}\n`);
  write(fx.crf, "Missions/Test/Old.conf", `SCR_MissionHeader {\n World "Worlds/Test/Old.ent"\n}\n`);
  const base = commit(fx.crf);
  cmd(fx.crf, "update-ref", releaseRef, base);
  write(fx.crf, init, `GenericEntity NewLobby : "{${lobbyMeta}}${lobbyEt}" {}\n`);
  const head = commit(fx.crf);
  const missing = cmd(fx.crf, "rev-parse", `${base}:Worlds/Test/Old_Layers/_INIT.layer`);
  fs.unlinkSync(join(fx.crf, ".git", "objects", missing.slice(0, 2), missing.slice(2)));
  expect(await fx.lint({ head })).toMatchObject({ isError: false, clean: true, coverage: {
    Q9: { state: "incomplete", reasons: expect.arrayContaining([expect.stringContaining("Unreadable blob Worlds/Test/Old_Layers/_INIT.layer")]) },
    Q5: { state: "checked" },
  } });
});

it("a listed missing layer and a corrupt mission conf do not become empty input", async () => {
  const fx = makeFixture();
  cleanWorld(fx);
  const layer = "Worlds/Test/Mission_Layers/Missing.layer";
  const conf = "Missions/Test/Mission.conf";
  write(fx.crf, layer, "GenericEntity MissingPlacement {}\n");
  write(fx.crf, conf, "SCR_MissionHeader {\n");
  putMeta(fx.crf, conf, "7777777777777777");
  const head = commit(fx.crf);
  const missing = cmd(fx.crf, "rev-parse", `${head}:${layer}`);
  fs.unlinkSync(join(fx.crf, ".git", "objects", missing.slice(0, 2), missing.slice(2)));
  expect(await fx.lint({ head })).toMatchObject({ isError: false, clean: false, coverage: {
    Q5: { state: "incomplete", reasons: expect.arrayContaining([expect.stringContaining(layer), expect.stringContaining(conf)]) },
    Q7: { state: "incomplete" },
  } });
});

it("uses production trust for clones, data-only roots, and linked worktree refusal", async () => {
  const fx = makeFixture();
  vi.stubEnv("ENFUSION_WORKBENCH_PROFILE", "");
  vi.stubEnv("ENFUSION_FORBIDDEN_DIRS", "");
  const projectPath = join(fx.dir, "projects");
  fs.mkdirSync(projectPath);
  const config = { projectPath: fx.dir, defaultMod: "CRF" } as Config;
  write(fx.crf, "Tools/Validation/validate_mission.py", "");
  write(fx.crf, "addon.gproj", descriptor(CRF_GUID));
  write(fx.lobby, "addon.gproj", descriptor(LOBBY_GUID));
  const head = commit(fx.crf);
  const lobby = commit(fx.lobby);
  delete fx.readers.roots;
  expect(await fx.lint({}, config)).toMatchObject({ isError: false, header: { head, base: fx.base, lobby } });
  const runner = vi.spyOn(fx.readers, "git");
  expect(await fx.lint({ crfPath: fx.crf, lobbyPath: fx.lobby }, { projectPath } as Config))
    .toMatchObject({ isError: true, error: "Mission QA needs a trusted git clone of CRF." });
  expect(runner).not.toHaveBeenCalled();
  expect(await fx.lint({ crfPath: fx.crf, lobbyPath: fx.lobby }, { projectPath: fx.crf } as Config))
    .toMatchObject({ isError: false, clean: false, header: { lobby: "Lobby is not a trusted clone" } });
  expect(runner.mock.calls.every(([, argv]) => !argv.includes(fx.lobby))).toBe(true);
  runner.mockClear();
  const linked = join(fx.dir, "linked");
  cmd(fx.crf, "worktree", "add", "--detach", linked, head);
  expect(await fx.lint({ crfPath: linked, lobbyPath: fx.lobby }, config))
    .toMatchObject({ isError: true, error: "Mission QA does not read linked CRF worktrees. Use the main CRF clone and pass head as the branch or SHA." });
  expect(await fx.lint({ crfPath: fx.lobby, lobbyPath: fx.lobby }, config))
    .toMatchObject({ isError: true, error: expect.stringContaining("No CRF clone with Tools/Validation/validate_mission.py") });
  expect(await fx.lint({ crfPath: fx.crf, lobbyPath: fx.lobby }, { ...config, workshopPath: fx.crf }))
    .toMatchObject({ isError: true, error: expect.stringContaining("forbidden or unreadable path") });
  expect(runner).not.toHaveBeenCalled();
});

it("reports only added global logging, skipping strings, comments and local shadows", async () => {
  const fx = makeFixture();
  const old = `class Fixture {
 void Run() {
  Print("unchanged");
  // Print("comment");
  string message = "Print(quoted)";
 }
}
class Local {
 void Print(string msg) {}
 void Run() { Print("shadow"); }
}
class Missing : AbsentParent {
 void Run() {}
}
`;
  const before = `class Fixture {
 void Run() {
  Print("unchanged");
 }
}
class Missing : AbsentParent {
 void Run() {}
}
`;
  write(fx.crf, "Log.c", "\ufeff" + before.replace(/\n/g, "\r\n"));
  cmd(fx.crf, "update-ref", releaseRef, commit(fx.crf));
  write(fx.crf, "Log.c", "\ufeff" + old.replace('string message = "Print(quoted)";', 'string message = "Print(quoted)";\n  PrintFormat("%1", message);')
    .replace("void Run() {}", 'void Run() { Print("unknown parent"); }').replace(/\n/g, "\r\n"));
  commit(fx.crf);
  const r = await fx.lint();
  if (r.isError) throw new Error(r.error);
  expect(r.findings.filter((f) => f.rule === "Q1" && !f.summary)).toMatchObject([{ line: 6, text: "PrintFormat call.", count: 1 }]);
  expect(r.coverage.Q1.reasons).toEqual([expect.stringContaining("cannot resolve parent class AbsentParent")]);
  expect(r.coverage.Q5.state).toBe("not applicable");
  expect(r.coverage.Q9.state).toBe("not applicable");
});

it("ignores unchanged or cached action paths and records unresolved action calls", async () => {
  const fx = makeFixture();
  const old = `class Action {
 bool m_cached;
 bool CanBeShownScript() { return FindEntityByName("old") != null; }
}
class OtherAction {
 bool CanBeShownScript() { return true; }
 bool ExistingHelper() { return FindEntityByName("new path") != null; }
}
`;
  write(fx.crf, "Action.c", old);
  cmd(fx.crf, "update-ref", releaseRef, commit(fx.crf));
  write(fx.crf, "Action.c", old.replace("\n}\n", "\n bool CanBePerformedScript() { return m_cached; }\n string GetActionNameScript() { return Unavailable(); }\n}\n")
    .replace("bool CanBeShownScript() { return true; }", "bool CanBeShownScript() { return ExistingHelper(); }"));
  commit(fx.crf);
  const r = await fx.lint();
  if (r.isError) throw new Error(r.error);
  expect(r.findings).toMatchObject([{ rule: "Q2c", file: "Action.c", line: 8,
    context: [{ file: "Action.c", line: 9, rev: "head" }] }]);
  expect(r.coverage.Q2c).toMatchObject({ state: "incomplete", reasons: [expect.stringContaining("unresolved call Unavailable")] });
});

it("flags CLI switches, test-only declarations and a scheduling-only logging timer", async () => {
  const fx = makeFixture();
  fx.readers.apiClass = indexed;
  write(fx.crf, "Setup.c", `class FixtureSelfCheck { ScriptCallQueue queue;
 void Setup() {
  System.IsCLIParam("enabled");
  System.GetCLIParam("enabled");
  MissionProbe();
  queue.CallLater(Schedule, 1000, true);
  queue.CallLater(Schedule, 1, false);
 }
 void MissionProbe() {}
 void Schedule() { queue.CallLater(Trace, 1000, false); }
 void Trace() { Print("diagnostic"); }
 void Production() { System.GetWorld(); }
}
`);
  commit(fx.crf);
  const r = await fx.lint();
  if (r.isError) throw new Error(r.error);
  const lines = (rule: string) => r.findings.filter((f) => f.rule === rule && !f.summary).map((f) => f.line);
  expect(lines("Q2b")).toEqual([]);
  expect(lines("Q3a")).toEqual([3, 4]);
  expect(lines("Q3b")).toEqual([1, 5, 9]);
  expect(lines("Q3c")).toEqual([6]);
});

it("uses pinned class declarations rather than like-named methods for Q4", async () => {
  const fx = makeFixture();
  write(fx.crf, "Framework.c", "class Framework { }\n");
  cmd(fx.crf, "update-ref", releaseRef, commit(fx.crf));
  write(fx.lobby, "LobbyClass.c", "class LobbyClass { }\n");
  commit(fx.lobby);
  fx.readers.game = () => ({ paths: ["Vanilla.c"], text: () => "class Vanilla {\n void SameNamed() {}\n}\n" });
  write(fx.crf, "Framework.c", "class Framework { int field; }\n");
  write(fx.crf, "Overrides.c", `modded class Framework {}
// Why modded: explains lobby behavior
modded class LobbyClass {}
modded class Vanilla {}
modded class SameNamed {}
modded class ThirdParty {}
class MissionClass {}
modded class MissionClass {}
`);
  commit(fx.crf);
  const r = await fx.lint();
  if (r.isError) throw new Error(r.error);
  expect(r.findings.filter((f) => f.rule === "Q4").map((f) => [f.line, f.level, f.text])).toEqual([
    [1, "FAIL", "Framework (CRF): missing Why modded reason."],
    [3, "INFO", "LobbyClass (Lobby): explains lobby behavior."],
    [4, "FAIL", "Vanilla (base game): missing Why modded reason."],
    [5, "WARN", "SameNamed: owner unknown."],
    [6, "WARN", "ThirdParty: owner unknown."],
  ]);
});

it("checks the confirmed vanilla deleter entry through a helper", async () => {
  const fx = makeFixture();
  cleanWorld(fx);
  write(fx.crf, "Placed.c", `class Placed : Intermediate {
 override void PerformDeletion() { Helper(); }
 void Helper() { QueryEntitiesBySphere(); }
}
class Other {
 void PerformDeletion() { FindEntityByName("not a recognized entry"); }
}
class Intermediate : SCR_PrefabDeleterEntity {}
`);
  write(fx.crf, init, `GenericEntity Lobby : "{${lobbyMeta}}${lobbyEt}" {}\nPlaced One {}\nOther Two {}\n`);
  commit(fx.crf);
  const r = await fx.lint();
  if (r.isError) throw new Error(r.error);
  expect(r.findings.filter((f) => f.rule === "Q7" && f.level === "WARN")).toMatchObject([
    { file: init, line: 2, context: [{ file: "Placed.c", line: 3, rev: "head" }] },
  ]);
  expect(r.findings).toEqual(expect.arrayContaining([expect.objectContaining({ rule: "Q7", summary: true, count: 1 })]));
});

it("reports an unresolved Q7 call target without classifying it as logging", async () => {
  const fx = makeFixture();
  cleanWorld(fx);
  write(fx.crf, "Placed.c", "class Placed {\n void OnPostInit() { UnavailableLoadCall(); }\n}\n");
  write(fx.crf, init, `GenericEntity Lobby : "{${lobbyMeta}}${lobbyEt}" {}\nPlaced One {}\n`);
  commit(fx.crf);
  const r = await fx.lint();
  if (r.isError) throw new Error(r.error);
  expect(r.coverage.Q7).toMatchObject({ state: "incomplete", reasons: [expect.stringContaining("unresolved call UnavailableLoadCall")] });
  expect(r.findings.filter((f) => f.rule === "Q7")).toEqual([]);
});

it("keeps direct and indirect unresolved deleter calls incomplete regardless of name", async () => {
  const fx = makeFixture();
  write(fx.crf, "Direct.c", "class FixtureDeleter { void Setup() { Dump(); } }\n");
  write(fx.crf, "Indirect.c", "class IndirectDeleter {\n void Setup() { Helper(); }\n void Helper() { Dump(); }\n}\n");
  commit(fx.crf);
  const r = await fx.lint();
  expect(r).toMatchObject({ isError: false, clean: false, coverage: { Q7: { state: "incomplete", reasons: expect.arrayContaining([
    expect.stringContaining("Direct.c:1: unresolved call Dump in Setup"),
    expect.stringContaining("Indirect.c:3: unresolved call Dump in Helper"),
  ]) } } });
});

const actionTimer = `class Action {
 ScriptCallQueue queue;
 void Setup() { queue.CallLater(Tick, 1500, true); }
 bool CanBeShownScript() { Tick(); return true; }
 void Tick() { LogKill(); }
}
`;
it.each([
  ["mission deleter", "Q7", "class FixtureDeleter { void Setup() { LogKill(); } }", false, "Setup"],
  ["mission action timer path", "Q2c", actionTimer, false, "Tick"],
  ["changed CRF global on an action timer path", "Q2c", actionTimer, true, "Tick"],
  ["changed CRF global on a deleter", "Q7", "class FixtureDeleter { void Setup() { LogKill(); } }", true, "Setup"],
] as const)("keeps a global called by a %s incomplete", async (_, rule, caller, framework, method) => {
  const fx = makeFixture();
  if (framework) {
    write(fx.crf, "Globals.c", 'void LogKill() { Print("old"); }\n');
    cmd(fx.crf, "update-ref", releaseRef, commit(fx.crf));
  }
  write(fx.crf, "Globals.c", 'void LogKill() { Print("x"); }\n');
  write(fx.crf, "Caller.c", `${caller}\n`);
  commit(fx.crf);
  const result = await fx.lint();
  if (result.isError) throw new Error(result.error);
  expect(result.findings.filter((f) => f.rule === rule)).toEqual([]);
  expect(result.coverage[rule]).toEqual({
    state: "incomplete", reasons: [`Caller.c:${rule === "Q2c" ? 5 : 1}: unresolved call LogKill in ${method}.`],
  });
});

it("keeps the vanilla GetGame timer exception without trusting its mission shadow on a deleter", async () => {
  const fx = makeFixture();
  fx.readers.apiClass = indexed;
  const getGame = "ArmaReforgerScripted GetGame() { return g_ARGame; }\n";
  let vanilla: string | undefined = getGame;
  fx.readers.game = () => ({ paths: vanilla ? ["scripts/Game/game.c"] : [], text: () => vanilla });
  write(fx.crf, "Timer.c", `class TimerDeleter {
 ScriptCallQueue queue;
 void Setup() { queue.CallLater(LogOnly, 1500, true); }
 void LogOnly() { GetGame(); Print("trace"); }
}
`);
  commit(fx.crf);
  const inspect = async () => {
    const inventory: QaInventory = [];
    const result = await fx.lint({}, {} as Config, inventory);
    if (result.isError) throw new Error(result.error);
    const [timer] = inventory;
    return { timer, q7: result.coverage.Q7 };
  };
  const stock = await inspect();
  expect(stock.timer.verdict?.state).toBe("WARN");
  expect(stock.timer.calls).toContainEqual(expect.objectContaining({ call: "GetGame", globalBody: "return g_ARGame;" }));
  write(fx.crf, "MissionGlobal.c", getGame);
  commit(fx.crf);
  const shadow = await inspect();
  expect(shadow.timer.verdict).toMatchObject({ state: "incomplete", reasons: [expect.stringContaining("unknown effect of external call GetGame")] });
  expect(shadow.timer.calls).toContainEqual(expect.objectContaining({ call: "GetGame", source: "script", globalBody: undefined }));
  vanilla = undefined;
  expect((await inspect()).q7).toEqual({ state: "incomplete", reasons: [
    "Timer.c:3: dispatch not settled: ScriptCallQueue.CallLater (unreadable sources: vanilla scripts unavailable).",
    "Timer.c:4: unresolved call GetGame in LogOnly.",
  ] });
});

it("uses typed engine and pinned script declarations as opaque call leaves", async () => {
  const fx = makeFixture();
  write(fx.crf, "Framework.c", "class Framework { void Use() { UnsearchedFramework(); } }\nvoid GlobalUse() { UnsearchedGlobal(); }\n");
  cmd(fx.crf, "update-ref", releaseRef, commit(fx.crf));
  write(fx.lobby, "LobbyMethods.c", "class LobbyMethods { void Use() { UnsearchedLobby(); } }\n");
  commit(fx.lobby);
  fx.readers.game = () => ({ paths: ["VanillaMethods.c"], text: () => "class VanillaMethods { void Use() { UnsearchedVanilla(); } }" });
  fx.readers.apiClass = (config, name) => name === "Engine"
    ? { name, parents: [], methods: [{ name: "DoWork", returnType: "void" }] } : indexed(config, name);
  const body = "Engine.DoWork(); Framework.Use(); LobbyMethods.Use(); VanillaMethods.Use(); GlobalUse();";
  const script = (extra: string) => `class FixtureDeleter {\n bool CanBeShownScript() { ${body} ${extra} return true; }\n void Setup(ScriptCallQueue queue) { queue.CallLater(Tick, 1500, true); }\n void Tick() { ${body} ${extra} }\n}\nclass Extended : Framework {\n void Setup(ScriptCallQueue queue) { queue.CallLater(Use, 1500, true); }\n}\n`;
  write(fx.crf, "Fixture.c", script(""));
  commit(fx.crf);
  const known = await fx.lint();
  expect(known).toMatchObject({ isError: false, coverage: { Q2c: { state: "incomplete" }, Q3c: { state: "incomplete", reasons: [
    expect.stringContaining("unknown effect of external call Engine.DoWork in Tick"),
    expect.stringContaining("Use: dispatch not settled: Framework.Use"),
  ] } } });
  if (known.isError) throw new Error(known.error);
  expect(known.coverage.Q2c.reasons).toEqual(["Fixture.c:2: dispatch not settled: Framework.Use (subclasses: Extended)."]);
  expect(known.coverage.Q7.reasons).toEqual([2, 4].map((line) => `Fixture.c:${line}: dispatch not settled: Framework.Use (subclasses: Extended).`));
  expect(known.findings.filter((f) => ["Q2c", "Q3c", "Q7"].includes(f.rule))).toEqual([]);
  write(fx.crf, "Fixture.c", script("Other.DoWork();"));
  commit(fx.crf);
  const unknown = await fx.lint();
  expect(unknown).toMatchObject({ isError: false, clean: false, coverage: {
    Q2c: { state: "incomplete", reasons: [
      expect.stringContaining("dispatch not settled: Framework.Use"), expect.stringContaining("Other.DoWork"),
    ] },
    Q3c: { state: "incomplete", reasons: expect.arrayContaining([expect.stringContaining("Other.DoWork")]) },
    Q7: { state: "incomplete", reasons: expect.arrayContaining([expect.stringContaining("Other.DoWork")]) },
  } });
  if (unknown.isError) throw new Error(unknown.error);
  expect(unknown.findings.filter((f) => ["Q2c", "Q7"].includes(f.rule))).toEqual([]);
});

it("keeps logging timers through proven queue scheduling and marks opaque helper effects incomplete", async () => {
  const fx = makeFixture();
  write(fx.crf, "ExternalBase.c", "class ExternalBase { void Remove(Class callback) { OpaqueWork(); } }\n");
  cmd(fx.crf, "update-ref", releaseRef, commit(fx.crf));
  fx.readers.apiClass = (_config, name) => name === "ScriptCallQueue"
    ? { name, parents: [], methods: ["CallLater", "Remove"].map((name) => ({ name, returnType: "void" })) }
    : name === "External" ? { name, parents: [], staticMethods: [{ name: "DoWork", returnType: "void" }] } : undefined;
  write(fx.crf, "Timers.c", `class Timers : ExternalBase {
 ScriptCallQueue queue;
 void Setup() {
  queue.CallLater(Schedule, 1500, true);
  queue.CallLater(WithExternal, 1500, true);
  queue.CallLater(WithExternalRemove, 1500, true);
 }
 void Schedule() {
  queue.Remove(Trace);
  queue.CallLater(Trace, 1500, false);
 }
 void WithExternal() { Trace(); Helper(); }
 void WithExternalRemove() { Remove(Trace); }
 void Helper() { External.DoWork(); }
 void Trace() { Print("trace"); }
}
`);
  commit(fx.crf);
  const r = await fx.lint();
  if (r.isError) throw new Error(r.error);
  expect(r.coverage.Q3c).toMatchObject({ state: "incomplete", reasons: [
    expect.stringMatching(/WithExternal:.*unknown effect of external call External\.DoWork in Helper/),
    expect.stringMatching(/WithExternalRemove:.*dispatch not settled: ExternalBase\.Remove/),
  ] });
  expect(r.findings.filter((f) => f.rule === "Q3c")).toMatchObject([{ line: 4, level: "WARN" }]);
});

it("resolves real API entries, generic declarations, constructors and typed call chains", async () => {
  const fx = makeFixture();
  fx.readers.apiClass = indexed;
  fx.readers.game = () => ({ paths: ["game.c"], text: () => `
class ChimeraGame : Game {}
ArmaReforgerScripted GetGame() { return g_Game; }
` });
  write(fx.crf, "Action.c", `class MissionClass {
 Game AsGame() { return GetGame(); }
 MissingType NoType() { return null; }
}
class Action {
 ref array<vector> m_aLandings;
 ref map<int, ref array<vector>> m_Map;
 bool CanBeShownScript() {
  ChimeraCharacter.Cast(null);
  m_aLandings.Count();
  m_Map.Count();
  ref set<int> values;
  values.Count();
  typename kind = ChimeraCharacter;
  kind.IsInherited(ChimeraCharacter);
  this.m_aLandings.Count();
  MissionClass obj = new MissionClass();
  GetGame().GetWorld();
  obj.AsGame().GetWorld();
  return true;
 }
}
`);
  commit(fx.crf);
  const dispatch = [18, 19].map((line) => `Action.c:${line}: dispatch not settled: Game.GetWorld (subclasses: ChimeraGame).`);
  expect(await fx.lint()).toMatchObject({ isError: false, coverage: { Q2c: { state: "incomplete", reasons: dispatch } } });
  const script = fs.readFileSync(join(fx.crf, "Action.c"), "utf8");
  write(fx.crf, "Action.c", script.replace("return true;", "obj.NoType().GetWorld();\n  GetGame().NoSuchMethod();\n  return true;"));
  commit(fx.crf);
  expect(await fx.lint()).toMatchObject({ isError: false, clean: false, coverage: { Q2c: { state: "incomplete", reasons: [
    ...dispatch, expect.stringContaining("unresolved call GetWorld"), expect.stringContaining("unresolved call NoSuchMethod"),
  ] } } });
});

it("walks a mission override instead of the framework body and leaves super opaque", async () => {
  const fx = makeFixture();
  write(fx.crf, "Framework.c", "class Framework { bool Work() { NeverInspectThis(); return false; } }\n");
  cmd(fx.crf, "update-ref", releaseRef, commit(fx.crf));
  write(fx.crf, "Action.c", "class Action : Framework { bool CanBeShownScript() { return Work(); } }\n");
  commit(fx.crf);
  const unmodded = await fx.lint();
  const dispatch = ["Action.c:1: dispatch not settled: Framework.Work (subclasses: Action)."];
  expect(unmodded).toMatchObject({ isError: false, coverage: { Q2c: { state: "incomplete", reasons: dispatch } }, findings: [] });
  write(fx.crf, "Override.c", `modded class Framework {
 override bool Work() { array<int> fresh = {}; return super.Work(); }
}\n`);
  commit(fx.crf);
  const modded = await fx.lint();
  if (modded.isError) throw new Error(modded.error);
  expect(modded.coverage.Q2c).toEqual({ state: "incomplete", reasons: dispatch });
  expect(modded.findings).toContainEqual(expect.objectContaining({
    rule: "Q2c", file: "Action.c", context: [{ file: "Override.c", line: 2, rev: "head" }],
  }));
});

it("does not assign a vanilla owner when an unreadable CRF declaration may take precedence", async () => {
  const fx = makeFixture();
  write(fx.crf, "Framework.c", "class Contested {}\n");
  const base = commit(fx.crf);
  cmd(fx.crf, "update-ref", releaseRef, base);
  write(fx.crf, "Override.c", "modded class Contested {}\n");
  commit(fx.crf);
  const blob = cmd(fx.crf, "rev-parse", `${base}:Framework.c`);
  fs.unlinkSync(join(fx.crf, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
  fx.readers.game = () => ({ paths: ["Vanilla.c"], text: () => "class Contested {}" });
  expect(await fx.lint()).toMatchObject({ isError: false, clean: false, findings: [], coverage: {
    Q4: { state: "incomplete", reasons: [expect.stringContaining("unreadable scripts: Framework.c")] },
  } });
});

it("replaces invalid bytes in declaration sources and scopes missing sources to the lookup that needs them", async () => {
  const fx = makeFixture();
  fx.readers.game = () => ({
    paths: ["Vanilla.c", "Missing.c"],
    text: (p) => p === "Vanilla.c" ? Buffer.concat([Buffer.from("// "), Buffer.from([0x80]), Buffer.from("\nclass Vanilla {}\n")]) : undefined,
  });
  write(fx.crf, "Script.c", "modded class Vanilla {}\n");
  commit(fx.crf);
  expect(await fx.lint()).toMatchObject({ isError: false, coverage: { Q4: { state: "checked" } },
    findings: [expect.objectContaining({ rule: "Q4", text: expect.stringContaining("Vanilla (base game)") })] });
  write(fx.crf, "Script.c", 'class Derived : Missing {\n void Run() { Print("test"); }\n}\n');
  commit(fx.crf);
  expect(await fx.lint()).toMatchObject({ isError: false, clean: false, coverage: {
    Q1: { state: "incomplete", reasons: [expect.stringContaining("Missing.c")] }, Q4: { state: "checked", reasons: [] },
  } });
  write(fx.crf, "Script.c", "modded class Missing {}\n");
  commit(fx.crf);
  expect(await fx.lint()).toMatchObject({ isError: false, clean: false, coverage: {
    Q1: { state: "checked", reasons: [] }, Q4: { state: "incomplete", reasons: [expect.stringContaining("Missing.c")] },
  } });
});

it("scopes metadata gaps to used GUIDs and checks positive game pak evidence without treating vanilla as a dependency", async () => {
  const fx = makeFixture();
  putMeta(fx.crf, "Orphan.et", "1111111111111111");
  cmd(fx.crf, "update-ref", releaseRef, commit(fx.crf));
  fx.readers.game = () => ({ paths: ["Vanilla.et"], text: () => undefined,
    resources: () => new Map([["2222222222222222", ["Vanilla.et"]]]) });
  write(fx.crf, "addon.gproj", descriptor(CRF_GUID).replace("}", ' Dependencies {\n "58D0FB3206B6F859"\n }\n}'));
  write(fx.crf, "Refs.c", 'const string ASSET = "{2222222222222222}Vanilla.et";\n');
  commit(fx.crf);
  expect(await fx.lint()).toMatchObject({ isError: false, clean: true, coverage: { Q6: { state: "checked", reasons: [] } } });
  write(fx.crf, "Refs.c", 'const string ASSET = "{1111111111111111}Orphan.et";\nconst string OTHER = "{3333333333333333}Unknown.et";\n');
  commit(fx.crf);
  expect(await fx.lint()).toMatchObject({ isError: false, clean: false, coverage: { Q6: { state: "incomplete", reasons: [
    expect.stringMatching(/1111111111111111.*Orphan\.et\.meta/),
    expect.stringMatching(/game pak.*3333333333333333/),
  ] } }, findings: [] });
});

it("keeps briefing and PR counts separate and matches assets once and by side", async () => {
  const fx = makeFixture();
  cleanWorld(fx);
  const direct = "Prefabs/Vehicles/BluePBR.et";
  write(fx.crf, direct, "GenericEntity {}\n");
  putMeta(fx.crf, direct, "7777777777777777");
  write(fx.crf, init, `GenericEntity Lobby : "{${lobbyMeta}}${lobbyEt}" {
 m_aMissionDescriptors {
  COA_MissionDescriptor "{4000000000000001}" {
   m_sTextData "BLUFOR Assets: 1x PBR, 105 mm battery"
  }
 }
}
GenericEntity Direct : "{7777777777777777}${direct}" {
 m_sFactionKey "BLUFOR"
}
COA_VehicleSpawner Spawn {
 m_sFactionKey "BLUFOR"
 m_rVehicle "{7777777777777777}${direct}"
}
COA_VehicleSpawner Opposite {
 m_sFactionKey "OPFOR"
 m_rVehicle "{7777777777777777}${direct}"
}
`);
  commit(fx.crf);
  const r = await fx.lint({ prText: "BLUFOR Assets: 2x PBR\nOPFOR Assets: 1x PBR, 1x Blue PBR" });
  if (r.isError) throw new Error(r.error);
  expect(r.coverage["Q5 briefing"].state).toBe("checked");
  expect(r.coverage["Q5 PR"].state).toBe("incomplete");
  expect(r.findings.filter((f) => f.rule === "Q5")).toEqual(expect.arrayContaining([
    expect.objectContaining({ comparison: "briefing", level: "FAIL", text: "BLUFOR PBR: 2 placed, 1 declared." }),
    expect.objectContaining({ comparison: "briefing", level: "WARN", text: expect.stringContaining("OPFOR BluePBR: no matching") }),
    expect.objectContaining({ comparison: "briefing", summary: true, count: 3, text: expect.stringContaining("3 vehicles placed against 1 explicitly counted") }),
    expect.objectContaining({ comparison: "PR", level: "WARN", text: expect.stringContaining("OPFOR BluePBR: ambiguous") }),
    expect.objectContaining({ comparison: "PR", summary: true, count: 3, text: expect.stringContaining("3 vehicles placed against 4 explicitly counted") }),
  ]));
  expect(r.findings.some((f) => f.comparison === "PR" && f.level === "FAIL")).toBe(false);
});

const rdbEntry = (path: string, guid: string) => {
  const bytes = Buffer.alloc(4 + path.length + 1 + 6 + 8);
  bytes.writeUInt32LE(path.length + 1);
  bytes.write(path, 4);
  Buffer.from(guid, "hex").reverse().copy(bytes, bytes.length - 8);
  return bytes;
};

it("uses only positive RDB evidence from committed dependencies, opening each RDB once", async () => {
  const fx = makeFixture();
  const a = "AAAAAAAAAAAAAAAA", b = "BBBBBBBBBBBBBBBB";
  const withDependency = (guid: string) => descriptor(CRF_GUID).replace("}", ` Dependencies {\n  "${guid}"\n }\n}`);
  write(fx.crf, "addon.gproj", withDependency(a));
  write(fx.crf, "Override.et", `GenericEntity : "{4444444444444444}Vehicles/Kept.et" {}
GenericEntity : "{4444444444444444}Vehicles/Wrong.et" {}
GenericEntity : "{4444444444444444}Vehicles/Kept.et" {}
GenericEntity : "{7777777777777777}Vehicles/Missing.et" {}\n`);
  putMeta(fx.crf, "Override.et", "5555555555555555");
  write(fx.crf, "Missing.et", "GenericEntity {}\n");
  write(fx.crf, "Orphan.et.meta", 'MetaFileClass {\n Name "{6666666666666666}Orphan.et"\n}\n');
  const head = commit(fx.crf);
  write(fx.crf, "addon.gproj", withDependency(b));
  const dir = `Workshop_A_${a}`, other = `Workshop_B_${b}`;
  write(fx.dir, `${dir}/addon.gproj`, descriptor(a));
  write(fx.dir, `${other}/addon.gproj`, descriptor(b));
  write(fx.dir, `${dir}/resourceDatabase.rdb`, rdbEntry("vehicles/kept.et", "4444444444444444"));
  write(fx.dir, `${other}/resourceDatabase.rdb`, rdbEntry("Vehicles/Missing.et", "7777777777777777"));
  const config = { workshopPath: fx.dir } as Config;
  fx.readers.dependencies = readQaDependencies;
  const r = await fx.lint({}, config);
  expect(r).toMatchObject({ isError: false, header: { head }, clean: false, coverage: { Q6: { state: "incomplete",
    reasons: [expect.stringContaining("Orphan.et.meta"), expect.stringContaining("Override.et:2: installed generation differs"),
       expect.stringContaining("Override.et:4: absent from installed dependency closure (1 members) for 7777777777777777")],
  } }, findings: [expect.objectContaining({ rule: "Q6", file: "Missing.et", line: 1, text: "Resource has no metadata." })] });
  if (r.isError) throw new Error(r.error);
  expect(r.findings.filter((f) => f.rule === "Q6")).toHaveLength(1);
  expect(guard.opened.filter((p) => /addon\.gproj|resourceDatabase\.rdb/.test(p)))
    .toEqual([join(dir, "addon.gproj"), join(dir, "resourceDatabase.rdb")]);
  for (const [i, bytes] of [rdbEntry("vehicles/kept.et", "8888888888888888"), Buffer.from([0xff])].entries()) {
    write(fx.dir, `${dir}/resourceDatabase.rdb`, bytes);
    const stamp = new Date((i + 1) * 1000);
    fs.utimesSync(join(fx.dir, dir, "resourceDatabase.rdb"), stamp, stamp);
    const missing = await fx.lint({}, config);
    expect(missing).toMatchObject({ isError: false, coverage: { Q6: { state: "incomplete", reasons: expect.arrayContaining([
       expect.stringMatching(/Override\.et:1: (?:absent from installed dependency closure|closure incomplete).*4444444444444444/),
    ]) } }, findings: r.findings });
  }
});

it("reads a committed loose dependency once and requires both metadata and the resource", async () => {
  const fx = makeFixture();
  const a = "AAAAAAAAAAAAAAAA", b = "BBBBBBBBBBBBBBBB";
  const withDependency = (guid: string) => descriptor(CRF_GUID).replace("}", ` Dependencies {\n  "${guid}"\n }\n}`);
  write(fx.crf, "addon.gproj", withDependency(a));
  write(fx.crf, "Refs.c", `
const string OK = "{4444444444444444}vehicles/kept.et";
const string REPEATED = "{4444444444444444}Vehicles/Kept.et";
const string WRONG = "{4444444444444444}Vehicles/Wrong.et";
const string ORPHAN = "{5555555555555555}Vehicles/Orphan.et";
const string DISK_ONLY = "{6666666666666666}Vehicles/Disk.et";
`);
  commit(fx.crf);
  write(fx.crf, "addon.gproj", withDependency(b));
  const dir = join(fx.dir, "Project With No GUID Suffix"), other = join(fx.dir, "Unselected Project");
  write(dir, "addon.gproj", descriptor(a));
  write(other, "addon.gproj", descriptor(b));
  write(dir, "Vehicles/Kept.et", "GenericEntity {}\n");
  putMeta(dir, "Vehicles/Kept.et", "4444444444444444");
  putMeta(dir, "Vehicles/Orphan.et", "5555555555555555");
  write(other, "Vehicles/Disk.et", "GenericEntity {}\n");
  putMeta(other, "Vehicles/Disk.et", "6666666666666666");
  fx.roots.lobby.tier = "data-only";
  fx.readers.dependencies = readQaDependencies;
  const r = await fx.lint({}, { projectPath: fx.dir } as Config);
  expect(r).toMatchObject({ isError: false, findings: [], coverage: { Q6: { state: "incomplete", reasons: [
    "Lobby is not a trusted clone.",
     expect.stringContaining("Refs.c:4: installed generation differs"), expect.stringContaining("Refs.c:5: absent from installed dependency closure"),
     expect.stringContaining("Refs.c:6: absent from installed dependency closure"),
  ] } } });
  const selected = relative(fx.dir, dir), unselected = relative(fx.dir, other);
  expect([...new Set(guard.listed.filter((p) => p === selected || p === unselected))]).toEqual([selected]);
  expect(guard.opened.filter((p) => /addon\.gproj|\.meta$|resourceDatabase\.rdb/.test(p)).sort()).toEqual([
    join(selected, "addon.gproj"), join(selected, "Vehicles", "Kept.et.meta"), join(selected, "Vehicles", "Orphan.et.meta"),
    join(unselected, "addon.gproj"),
  ].sort());
});

it("peels indexed receiver types and resolves typedefs only from the pinned sources", async () => {
  const fx = makeFixture();
  fx.readers.apiClass = indexed;
  fx.readers.game = () => ({ paths: ["scripts/Game/game.c"], text: () => "typedef ScriptInvokerBase<func> ScriptInvoker;\n" });
  write(fx.crf, "HeadTypes.c", "typedef array<vector> Removed;\ntypedef array<int> Changed;\n");
  cmd(fx.crf, "update-ref", releaseRef, commit(fx.crf));
  write(fx.crf, "HeadTypes.c", "typedef array<vector> Changed;\n");
  write(fx.lobby, "LobbyTypes.c", "typedef Changed LobbyAlias;\n");
  commit(fx.lobby);
  write(fx.crf, "Indexed.c", `typedef LobbyAlias HeadAlias;
class Element { void M() {} }
class Indexed {
 ref array<ref array<vector>> nested;
 array<string> labels;
 map<int,Element> lookup;
 ScriptInvoker GetOnStateChanged() { return null; }
 bool CanBeShownScript() {
  HeadAlias changed;
  nested[0].Count();
  nested[0][1].Length();
  labels[1 - 1].IsEmpty();
  lookup[0].M();
  changed[0].Length();
  GetOnStateChanged().Insert(OnStateChanged);
  return true;
 }
 void OnStateChanged() {}
}
`);
  commit(fx.crf);
  expect(await fx.lint()).toMatchObject({ isError: false, coverage: { Q2c: { state: "checked", reasons: [] } } });
  const good = fs.readFileSync(join(fx.crf, "Indexed.c"), "utf8");
  write(fx.crf, "Indexed.c", good.replace("return true;", `Removed removed;
  UnknownType unknown;
  array<UnknownType> values;
  vector staticArray[2];
  Cycle cycle;
  Clash clash;
  removed[0].Length();
  nested[lookup[0]].Count();
  values[0].M();
  staticArray[0].Length();
  cycle[0].M();
  clash[0].M();
  return true;`) + "typedef Cycle2 Cycle;\ntypedef Cycle Cycle2;\ntypedef array<int> Clash;\ntypedef array<vector> Clash;\n");
  commit(fx.crf);
  const bad = await fx.lint();
  if (bad.isError) throw new Error(bad.error);
  expect(bad.coverage.Q2c).toMatchObject({ state: "incomplete" });
  expect(bad.coverage.Q2c.reasons).toHaveLength(6);
});

it("drops proven caller-local writes but retains field, escaped and unknown provenance effects", async () => {
  const fx = makeFixture();
  fx.readers.apiClass = indexed;
  const source = (init: string, escape = "", other = "") => `class Timers {
 ScriptCallQueue queue;
 InventoryStorageManagerComponent inventory;
 ref array<BaseInventoryStorageComponent> m_Items;
 int m_Last;
 void Setup() { queue.CallLater(Watch, 1500, true); }
 void Watch() {
  if (m_Last == 1) return;
  m_Last = 1;
  queue.CallLater(LogValue, 1000, false);
 }
 void LogValue() { Print(Collect()); }
 int Collect() {
  int i = 0; i++;
  array<BaseInventoryStorageComponent> items = ${init};
  inventory.GetStorages(items);
  Mutate(items);
  ${escape}
  ${other}
  return i;
 }
 void Mutate(array<BaseInventoryStorageComponent> p) { p.Insert(null); }
 int ReadField() { return m_Items.Count(); }
 array<BaseInventoryStorageComponent> FromCall() { return m_Items; }
}`;
  const run = async (init: string, escape?: string, extra?: string) => {
    write(fx.crf, "Effects.c", source(init, escape, extra));
    commit(fx.crf);
    const inventory: QaInventory = [];
    const result = await fx.lint({}, {} as Config, inventory);
    if (result.isError) throw new Error(result.error);
    return inventory[0].verdict;
  };
  expect(await run("{}")).toMatchObject({ state: "WARN" });
  expect(await run("m_Items", "", "Opaque();")).toMatchObject({ state: "not reported", reasons: expect.arrayContaining([
    expect.stringMatching(/Effects\.c:\d+: writes m_Items, read by Timers\.ReadField/), expect.stringContaining("unresolved call Opaque"),
  ]) });
  expect(await run("FromCall()")).toMatchObject({ state: "incomplete", reasons: expect.arrayContaining([expect.stringContaining("unknown provenance of items")]) });
  expect(await run("{}", "m_Items = items;")).toMatchObject({ state: "not reported" });
  expect(await run("{}", "", "Opaque(items);")).toMatchObject({ state: "incomplete", reasons: expect.arrayContaining([
    expect.stringContaining("unknown provenance of items"), expect.stringContaining("unresolved call Opaque"),
  ]) });
});

it("does not treat initialization in another method as a read or credit mission out writes", async () => {
  const fx = makeFixture();
  fx.readers.apiClass = indexed;
  write(fx.crf, "Effects.c", `class Timers {
 ScriptCallQueue queue;
 ref array<int> m_Items = {};
 int m_Out;
 void Setup() {
  m_Items.Insert(0);
  queue.CallLater(InitOnly, 1500, true);
  queue.CallLater(RebindOnly, 1500, true);
  queue.CallLater(OutWrite, 1500, true);
 }
 void InitOnly() { m_Items.Insert(1); Print("trace"); }
 void RebindOnly() { Rebind(1); Print("trace"); }
 void OutWrite() { Set(m_Out); Print("trace"); }
 void Rebind(int p) { p = 1; }
 void Set(out int p) { p = 1; }
 int Read() { return m_Out; }
}
`);
  commit(fx.crf);
  const inv: QaInventory = [];
  await fx.lint({}, {} as Config, inv);
  expect(inv.map((t) => t.verdict?.state)).toEqual(["WARN", "WARN", "incomplete"]);
  expect(inv[2].verdict?.reasons).toEqual(expect.arrayContaining([
    expect.stringContaining("out/inout argument"), expect.stringContaining("out/inout assignment"),
  ]));
});

it.each([
  ["stored in a field", "m_Saved = items;", "", "not reported"],
  ["stored in a global", "g_Saved = items;", "", "incomplete"],
  ["inserted into another collection", "array<ref array<BaseInventoryStorageComponent>> other = {}; other.Insert(items);", "", "incomplete"],
  ["returned from the helper", "", "items", "incomplete"],
  ["passed to an unlisted external", "inventory.Unlisted(items);", "", "incomplete"],
] as const)("keeps a mutation of a fresh local %s but drops its non-escaping twin", async (_case, escape, returned, state) => {
  const fx = makeFixture();
  fx.readers.apiClass = (config, name) => {
    const cls = indexed(config, name);
    return name === "InventoryStorageManagerComponent" && cls
      ? { ...cls, methods: [...cls.methods ?? [], { name: "Unlisted", returnType: "void" }] }
      : cls;
  };
  const helper = (name: string, statement: string, value: string) => `
 array<BaseInventoryStorageComponent> ${name}() {
  array<BaseInventoryStorageComponent> items = {};
  inventory.GetStorages(items);
  ${statement}
  return ${value || "null"};
 }`;
  write(fx.crf, "Escapes.c", `ref array<BaseInventoryStorageComponent> g_Saved;
class Timers {
 ScriptCallQueue queue;
 InventoryStorageManagerComponent inventory;
 ref array<BaseInventoryStorageComponent> m_Saved;
 void Setup() {
  queue.CallLater(Escaping, 1500, true);
  queue.CallLater(NonEscaping, 1500, true);
 }
 void Escaping() { FillEscaping(); Print("trace"); }
 void NonEscaping() { FillNonEscaping(); Print("trace"); }
 array<BaseInventoryStorageComponent> ReadSaved() { return m_Saved; }
 ${helper("FillEscaping", escape, returned)}
 ${helper("FillNonEscaping", "", "")}
}`);
  commit(fx.crf);
  const inventory: QaInventory = [];
  const result = await fx.lint({}, {} as Config, inventory);
  if (result.isError) throw new Error(result.error);
  expect(inventory).toMatchObject([
    { target: "Escaping", verdict: { state, reasons: expect.arrayContaining([
      expect.stringMatching(/Escapes\.c:\d+: unknown provenance of items in FillEscaping$/),
    ]) } },
    { target: "NonEscaping", verdict: { state: "WARN", reasons: [] } },
  ]);
  if (_case === "passed to an unlisted external") {
    expect(inventory[0].verdict?.reasons).toContainEqual(expect.stringContaining("unknown effect of external call inventory.Unlisted"));
  }
});

it("distinguishes queue timer discovery from Q2b spelling and verifies the vanilla GetGame body", async () => {
  const fx = makeFixture();
  fx.readers.apiClass = indexed;
  let body = "return g_ARGame;";
  fx.readers.game = () => ({ paths: ["scripts/Game/game.c"], text: () => `ArmaReforgerScripted GetGame() { ${body} }` });
  write(fx.crf, "Timers.c", `class Other {
 void CallLater(func fn, int delay, bool repeat) {}
 void Remove(func fn) {}
}
class Timers {
 Other other;
 ScriptCallQueue queue;
 void Setup() {
  GetGame().GetCallqueue().CallLater(LogOnly, 2000, true);
  other.CallLater(LogOnly, 100, true);
  queue.CallLater(LogOnly, 100, true);
  missing.CallLater(LogOnly, 100, true);
  queue.CallLater(UnknownRemove, 2000, true);
  queue.CallLater(OtherRemove, 2000, true);
 }
 void LogOnly() { GetGame().GetCallqueue().Remove(LogOnly); Print("message"); }
 void UnknownRemove() { Remove(LogOnly); Print("message"); }
 void OtherRemove() { other.Remove(LogOnly); Print("message"); }
}
`);
  commit(fx.crf);
  const inspect = async () => {
    const inv: QaInventory = [];
    const result = await fx.lint({}, {} as Config, inv);
    if (result.isError) throw new Error(result.error);
    expect(result.findings.filter((f) => f.rule === "Q2b" && !f.summary)).toHaveLength(3);
    return inv.map(({ verdict }) => verdict);
  };
  expect((await inspect()).map((v) => v?.state)).toEqual(["WARN", "not reported", "WARN", "incomplete", "incomplete", "WARN"]);
  body = "return g_Other;";
  expect((await inspect())[0]).toMatchObject({ state: "incomplete", reasons: expect.arrayContaining([expect.stringContaining("unknown effect of external call GetGame")]) });
});

async function inspectTimers(fx: ReturnType<typeof makeFixture>, source: string) {
  fx.readers.apiClass = indexed;
  write(fx.crf, "TimerEvidence.c", source);
  commit(fx.crf);
  const inventory: QaInventory = [];
  const result = await fx.lint({}, {} as Config, inventory);
  if (result.isError) throw new Error(result.error);
  return { result, inventory };
}

const loggedHelper = 'class Worker {\n void Work() { Print("trace"); }\n}\n';
const timerClass = (body: string, extra = "", setup = "queue.CallLater(Tick, 1500, true);") => `class Timer {
 ScriptCallQueue queue;
 Worker worker;
 void Setup() { ${setup} }
 void Tick() { ${body} }
 ${extra}
}\n`;

it.each([
  ["override", "class Child : Worker { void Work() {} }", "worker.Work();", "incomplete"],
  ["subclass without override", "class Child : Worker {}", "worker.Work();", "incomplete"],
  ["modded child", "class Child : Worker {}\nmodded class Child { void Work() {} }", "worker.Work();", "incomplete"],
  ["scheduled override", "class Child : Worker { void Work() {} }", "queue.CallLater(worker.Work, 1500, false);", "incomplete"],
  ["nested scheduled override", "class Child : Worker { void Work() {} }", "queue.CallLater(Bridge, 1500, false);", "incomplete"],
  ["no subclass", "", "worker.Work();", "WARN"],
  ["modded own class", 'modded class Worker { void Work() { Print("modded"); } }', "worker.Work();", "WARN"],
] as const)("checks timer dispatch: %s", async (_, child, body, state) => {
  const { inventory } = await inspectTimers(makeFixture(), loggedHelper + child + "\n"
    + timerClass(body, "void Bridge() { queue.CallLater(worker.Work, 1500, false); }"));
  expect(inventory[0].verdict?.state).toBe(state);
  if (state === "incomplete") expect(inventory[0].verdict?.reasons.join()).toContain("dispatch not settled: Worker.Work (subclasses: Child)");
});

it("walks explicit super and static methods even when their class has a subclass", async () => {
  const { inventory } = await inspectTimers(makeFixture(), loggedHelper + `class Child : Worker {
 ScriptCallQueue queue;
 void Start() { queue.CallLater(Tick, 1500, true); }
 void Tick() { super.Work(); StaticWork(); }
 static void StaticWork() { Print("static"); }
}
class Grandchild : Child {}
class Host {
 ScriptCallQueue queue;
 Child child;
 void Setup() { queue.CallLater(Direct, 1500, true); queue.CallLater(child.Tick, 1500, true); }
 void Direct() { Child.StaticWork(); }
}`);
  expect(inventory.map((t) => t.verdict?.state)).toEqual(["incomplete", "WARN", "incomplete"]);
  const superTimer = await inspectTimers(makeFixture(), loggedHelper + `class Child : Worker {
 ScriptCallQueue queue;
 void Start() { queue.CallLater(Tick, 1500, true); }
 void Tick() { super.Work(); }
}`);
  expect(superTimer.inventory[0].verdict?.state).toBe("WARN");
});

it.each(["missing Lobby", "empty Lobby", "vanilla open failure", "unreadable head-only script"] as const)(
  "keeps dispatch unsettled with %s in all three rules", async (gap) => {
    const fx = makeFixture();
    if (gap === "missing Lobby") fx.roots.lobby.tier = "data-only";
    if (gap === "empty Lobby") { fs.unlinkSync(join(fx.lobby, "LobbyMarker.c")); commit(fx.lobby); }
    if (gap === "vanilla open failure") fx.readers.game = () => { throw new Error("fixture open failure"); };
    if (gap === "unreadable head-only script") write(fx.crf, "Unreadable.c", Buffer.from([0xff]));
    const { result, inventory } = await inspectTimers(fx, loggedHelper + timerClass("worker.Work();",
      "bool CanBeShownScript() { worker.Work(); return true; }")
      + "class FixtureDeleter { Worker worker; void Run() { worker.Work(); } }\n");
    const cause = { "missing Lobby": "pinned Lobby scripts unavailable", "empty Lobby": "pinned Lobby scripts unavailable",
      "vanilla open failure": "vanilla game reader unavailable", "unreadable head-only script": "head: Unreadable.c" }[gap];
    expect(inventory[0].verdict).toMatchObject({ state: "incomplete", reasons: expect.arrayContaining([expect.stringContaining(cause)]) });
    for (const rule of ["Q2c", "Q7"] as const) {
      expect(result.coverage[rule].reasons).toContainEqual(expect.stringContaining(`dispatch not settled: Worker.Work (unreadable sources: ${cause})`));
    }
    expect(result.findings.filter((f) => f.rule === "Q7")).toHaveLength(1);
  },
);

it("refuses to infer a method body through an unchanged pinned modded declaration", async () => {
  const fx = makeFixture();
  write(fx.crf, "PinnedMod.c", "modded class Worker { void Work() {} }\n");
  cmd(fx.crf, "update-ref", releaseRef, commit(fx.crf));
  const { inventory } = await inspectTimers(fx, loggedHelper + timerClass("worker.Work();"));
  expect(inventory[0].verdict).toMatchObject({ state: "incomplete", reasons: [expect.stringContaining("unresolved pinned modded declaration at PinnedMod.c:1")] });
});

it.each([true, false])("preserves baseline action findings with an unsettled dispatch (base allocates: %s)", async (baseAllocates) => {
  const fx = makeFixture();
  const body = baseAllocates ? 'string.Format("base");' : "";
  const childBody = baseAllocates ? "" : 'string.Format("child");';
  const action = `class Action { Worker worker; bool CanBeShownScript() { worker.Work(); return true; } }`;
  const base = `class Worker { void Work() { ${body} } }\n`;
  const safe = await inspectTimers(fx, base + action);
  const unsafe = await inspectTimers(fx, base + action + `\nclass Child : Worker { void Work() { ${childBody} } }`);
  const findings = (r: typeof safe) => r.result.findings.filter((f) => f.rule === "Q2c");
  expect(findings(safe)).toHaveLength(baseAllocates ? 1 : 0);
  expect(findings(unsafe)).toEqual(findings(safe));
  expect(safe.result.coverage.Q2c).toEqual({ state: "checked", reasons: [] });
  expect(unsafe.result.coverage.Q2c.reasons).toEqual(["TimerEvidence.c:2: dispatch not settled: Worker.Work (subclasses: Child)."]);
});

it.each(["explicit super", "modded own class"] as const)("keeps the action walk through %s", async (shape) => {
  const fx = makeFixture();
  const base = 'class Worker { void Work() { string.Format("base"); } }\n';
  const script = shape === "explicit super"
    ? "class Action : Worker { bool CanBeShownScript() { super.Work(); return true; } }"
    : 'modded class Worker { void Work() { string.Format("modded"); } }\nclass Action { Worker worker; bool CanBeShownScript() { worker.Work(); return true; } }';
  const { result } = await inspectTimers(fx, base + script);
  expect(result.findings.filter((f) => f.rule === "Q2c")).toHaveLength(1);
  expect(result.coverage.Q2c).toEqual({ state: "checked", reasons: [] });
});

it.each(["base logs", "only child logs", "nested logOnly", "load query"] as const)("preserves Q7 findings with an unsettled dispatch: %s", async (shape) => {
  const fx = makeFixture();
  const load = shape === "load query";
  if (load) {
    cleanWorld(fx);
    write(fx.crf, init, `GenericEntity Lobby : "{${lobbyMeta}}${lobbyEt}" {}\nPlaced One {}\n`);
  }
  const helper = shape === "nested logOnly" ? "void Bridge() { worker.Work(); }" : "";
  const work = load ? "QueryEntitiesBySphere();" : shape === "only child logs" ? "" : 'Print("base");';
  const script = `class Worker { void Work() { ${work} } }
class ${load ? "Placed" : "FixtureDeleter"} {
 Worker worker;
 void ${load ? "OnPostInit" : "Run"}() { ${helper ? "Bridge();" : "worker.Work();"} }
 ${helper}
}`;
  const safe = await inspectTimers(fx, script);
  const unsafe = await inspectTimers(fx, script + '\nclass Child : Worker { void Work() { Print("child"); } }');
  const findings = (r: typeof safe) => r.result.findings.filter((f) => f.rule === "Q7");
  expect(findings(safe).filter((f) => !f.summary)).toHaveLength(shape === "only child logs" ? 0 : helper ? 2 : 1);
  expect(findings(unsafe)).toEqual(findings(safe));
  expect(safe.result.coverage.Q7.reasons).toEqual([]);
  expect(unsafe.result.coverage.Q7.reasons).toEqual([
    `TimerEvidence.c:${helper ? 5 : 4}: dispatch not settled: Worker.Work (subclasses: Child).`,
  ]);
});

it.each([
  ["log-only branch", 'void Read() { if (!m_Warned) Print("once"); }', "", "WARN", undefined],
  ["log and remember", 'void Read() { if (!m_Warned) { Print("once"); m_Warned = true; } }', "", "WARN", undefined],
  ["early return gates a log", 'void Read() { if (m_Warned) return; Print("once"); }', "", "WARN", undefined],
  ["log with unknown timer call", 'void Read() { if (!m_Warned) Print("once"); }', "Unknown();", "incomplete", undefined],
  ["gameplay write", 'void Read() { if (!m_Warned) { Print("once"); m_Gameplay = true; } }', "", "not reported", "m_Warned, read by Timer.Read"],
  ["gameplay call", 'void End() {} void Read() { if (!m_Warned) { Print("once"); queue.Remove(End); } }', "", "not reported", "m_Warned, read by Timer.Read"],
  ["unclassified call in reader", 'void Read() { if (!m_Warned) { Print("once"); m_Gameplay = true; Unknown(); } }', "", "WARN", undefined],
  ["unclassified alternate branch", 'void Read() { if (!m_Warned) m_Gameplay = true; else Unknown(); }', "", "WARN", undefined],
  ["independent reader", 'void Read() { if (!m_Warned) Print("once"); } bool Gameplay() { return m_Warned; }', "", "not reported", "m_Warned, read by Timer.Gameplay"],
  ["independent field", 'void Read() { if (!m_Warned) Print("once"); } bool Gameplay() { return m_Gameplay; }', "m_Gameplay = true;", "not reported", "m_Gameplay, read by Timer.Gameplay"],
] as const)("checks logging guards before citing a field reader: %s", async (_, read, extra, state, proof) => {
  const { inventory } = await inspectTimers(makeFixture(), timerClass(
    `m_Warned = true; Print("tick"); ${extra}`, `bool m_Warned; bool m_Gameplay; ${read}`));
  const verdict = inventory[0].verdict;
  expect(verdict?.state).toBe(state);
  if (proof) expect(verdict).toMatchObject({ basis: "effect", reasons: [expect.stringContaining(proof)] });
  if (state === "incomplete") expect(verdict?.reasons).toEqual([expect.stringContaining("unresolved call Unknown")]);
});

it("excludes a collection read that only guards logging and updating the same collection", async () => {
  const { inventory } = await inspectTimers(makeFixture(), timerClass(
    'm_Warned.Insert(1); Print("tick");',
    'array<int> m_Warned; void Read() { if (m_Warned.IsEmpty()) { m_Warned.Insert(1); Print(string.Format("%1", 1)); } }'));
  expect(inventory[0].verdict?.state).toBe("WARN");
});

it("records the verdict's opaque script dispatch reason and identifies the global log call", async () => {
  const fx = makeFixture();
  write(fx.crf, "Pinned.c", "class External { void Work() {} }\n");
  cmd(fx.crf, "update-ref", releaseRef, commit(fx.crf));
  const { inventory } = await inspectTimers(fx, "class Child : External {}\n"
    + timerClass('external.Work(); Print("tick");', "External external;"));
  const [timer] = inventory;
  const dispatch = "dispatch not settled: External.Work (subclasses: Child)";
  expect(timer.verdict).toMatchObject({ state: "incomplete", reasons: [expect.stringContaining(dispatch)] });
  expect(timer.calls).toEqual([
    expect.objectContaining({ call: "external.Work", source: "script", evidence: dispatch }),
    expect.objectContaining({ call: "Print", source: "log", evidence: "global log API" }),
  ]);
});

it.each([
  ["compound writes", "m_Value++; ++m_Value; m_Value += 1;", undefined],
  ["direct log argument", 'Print(m_Value);', undefined],
  ["logging helper argument", "Log(m_Value);", undefined],
  ["out argument", "Reset(m_Value);", undefined],
  ["other object", "Timer other; int value = other.m_Value;", undefined],
  ["condition twin", "if (m_Value > 0) return true; return false;", "m_Value"],
  ["separate gameplay field", "Log(m_Value); if (m_Other) return true; return false;", "m_Other"],
] as const)("counts only positive reads: %s", async (_, read, field) => {
  const { inventory } = await inspectTimers(makeFixture(), timerClass(
    'm_Value = 1; m_Other = true; Print("tick");',
    `int m_Value; bool m_Other; bool Read() { ${field ? read : `${read} return false;`} }
     void Log(int value) { Print(value); } void Reset(out int p) { p = 0; }`));
  expect(inventory[0].verdict).toMatchObject(field ? {
    state: "not reported", basis: "effect", reasons: [expect.stringContaining(`writes ${field}, read by Timer.Read`)],
  } : { state: "WARN" });
});

it.each(["parent reads", "child reads", "intermediate redeclares"] as const)("checks declaring-field identity when %s", async (shape) => {
  const parentWrites = shape !== "parent reads";
  const tick = (write: string) => `ScriptCallQueue queue; void Setup() { queue.CallLater(Tick, 1500, true); }
    void Tick() { ${write} Print("tick"); }`;
  const { inventory } = await inspectTimers(makeFixture(), `class Parent {
 int m_Value; ${parentWrites ? "void Write() { m_Value = 1; }" : "int Read() { return m_Value; }"}
}
class Child : Parent {
 ${shape === "intermediate redeclares" ? "int m_Value;" : parentWrites ? "int Read() { return m_Value; } " + tick("super.Write();") : tick("m_Value = 1;")}
}
${shape === "intermediate redeclares" ? `class Grandchild : Child { int Read() { return m_Value; } ${tick("super.Write();")} }` : ""}`);
  expect(inventory[0].verdict).toMatchObject(shape === "intermediate redeclares" ? { state: "WARN" }
    : { state: "not reported", basis: "effect", reasons: [expect.stringContaining(`read by ${parentWrites ? "Child" : "Parent"}.Read`)] });
});

it.each(["discarded", "discarded after condition", "condition", "return", "map"] as const)(
  "uses the documented collection routes only with a used reader: %s", async (shape) => {
    const map = shape === "map";
    const read = {
      discarded: "m_Items.IsEmpty();", "discarded after condition": "if (true) m_Items.IsEmpty();",
      condition: "if (!m_Items.IsEmpty()) return true;", return: "return !m_Items.IsEmpty();",
      map: "if (!m_Items.IsEmpty()) return m_Items.GetElement(0) > 0;",
    }[shape];
    const { inventory } = await inspectTimers(makeFixture(), timerClass(
      `${map ? "m_Items.Insert(1, 2)" : "m_Items.RemoveOrdered(0)"}; Print("tick");`,
      `${map ? "map<int, int>" : "array<int>"} m_Items; bool Read() { ${read} return false; }`));
    expect(inventory[0].verdict).toMatchObject(shape.startsWith("discarded") ? { state: "WARN" } : {
      state: "not reported", basis: "effect", reasons: [expect.stringContaining("read by Timer.Read")],
    });
  },
);

it("does not treat diagnostic counters or undocumented map removal as proof of a gameplay effect", async () => {
  const { inventory } = await inspectTimers(makeFixture(), loggedHelper + "class Child : Worker {}\n" + timerClass(
    "m_Count++; m_Entries.Remove(0); worker.Work();", "int m_Count; map<int, int> m_Entries;")
    + "class Observer { Timer timer; int Read() { return timer.m_Count; } }\n");
  expect(inventory[0].verdict).toMatchObject({ state: "incomplete", reasons: [
    expect.stringContaining("unknown effect of external call m_Entries.Remove"),
    expect.stringContaining("dispatch not settled: Worker.Work"),
  ] });
});

it.each(["out", "inout"])("treats %s mutation and rebinding as unknown, including caller locals", async (mode) => {
  const { inventory } = await inspectTimers(makeFixture(), timerClass(
    "array<int> items = {}; items.Insert(1); Reset(items); items.Insert(2); Reset(m_Items);",
    `array<int> m_Items;
     void Reset(${mode} array<int> p) { array<int> fresh = {}; p = fresh; if (true) p = m_Items; }`));
  expect(inventory[0].verdict).toMatchObject({ state: "incomplete", reasons: expect.arrayContaining([
    expect.stringContaining("out/inout argument p to Reset"), expect.stringContaining("out/inout assignment to p"),
  ]) });
});

it.each([
  ["known and silent", "array<int> values = {}; values.Insert(1);", "", "no logging", ""],
  ["known logging", 'Print("tick");', "", "", ""],
  ["logging with unknown", 'Print("tick"); Mystery();', "", "", "Mystery"],
  ["delete with unknown", "delete worker; Mystery();", "", "effect", "Mystery"],
  ["effect with out", "m_Value = 1; Reset(m_Value);", "int m_Value; int Read() { return m_Value; } void Reset(out int p) { p = 1; }", "effect", "out/inout"],
] as const)("records verdict precedence: %s", async (_, body, extra, basis, unknown) => {
  const { inventory } = await inspectTimers(makeFixture(), timerClass(body, extra));
  const verdict = inventory[0].verdict!;
  expect(verdict.state).toBe(basis ? "not reported" : unknown ? "incomplete" : "WARN");
  expect(verdict.basis ?? "").toBe(basis);
  if (unknown) expect(verdict.reasons.join()).toContain(unknown);
  if (body.startsWith("delete")) expect(verdict.reasons[0]).toMatch(/TimerEvidence\.c:\d+: delete in Tick/);
});

it.each(["field shadow", "two locals", "one local", "one field"] as const)("checks pure receiver scope: %s", async (shape) => {
  const { inventory } = await inspectTimers(makeFixture(), `class Items { bool IsEmpty() { Print("field"); return false; } }\n`
    + timerClass({
      "field shadow": "{ array<int> values = {}; } values.IsEmpty();",
      "two locals": "{ array<int> values = {}; } { array<int> values = {}; values.IsEmpty(); }",
      "one local": 'array<int> values = {}; values.IsEmpty(); Print("tick");',
      "one field": 'values.IsEmpty(); Print("tick");',
    }[shape], shape === "field shadow" ? "Items values;" : shape === "one field" ? "array<int> values;" : ""));
  expect(inventory[0].verdict).toMatchObject(shape === "one local" || shape === "one field"
    ? { state: "WARN" } : { state: "incomplete", reasons: [expect.stringContaining("ambiguous receiver scope")] });
});

it("rejects the non-queue exemption for a shadowed receiver and keeps the unshadowed twin", async () => {
  const { inventory } = await inspectTimers(makeFixture(), `class Other { void CallLater(func fn, int delay, bool repeat) {} }\n`
    + timerClass("", "Other other;", "{ Other queue; } queue.CallLater(Tick, 1500, true); other.CallLater(Tick, 1500, true);"));
  expect(inventory.map((t) => t.verdict)).toMatchObject([
    { state: "incomplete", reasons: [expect.stringContaining("ambiguous receiver scope")] },
    { state: "not reported", basis: "not a queue timer" },
  ]);
});

it.each(["mission", "CRF", "Lobby", "unreadable vanilla"] as const)("does not give %s the vanilla GetGame exemption", async (source) => {
  const fx = makeFixture();
  fx.readers.apiClass = indexed;
  const getGame = "ArmaReforgerScripted GetGame() { return g_ARGame; }\n";
  fx.readers.game = () => ({ paths: ["scripts/Game/game.c"], text: () => source === "unreadable vanilla" ? undefined : getGame });
  if (source === "CRF") {
    write(fx.crf, "Framework.c", getGame);
    cmd(fx.crf, "update-ref", releaseRef, commit(fx.crf));
  } else if (source === "Lobby") {
    write(fx.lobby, "Lobby.c", getGame);
    commit(fx.lobby);
  } else if (source === "mission") write(fx.crf, "MissionGlobal.c", getGame);
  write(fx.crf, "Timer.c", `class Timer {
 ScriptCallQueue queue;
 void Setup() { queue.CallLater(LogOnly, 1500, true); }
 void LogOnly() { GetGame(); Print("trace"); }
}
`);
  commit(fx.crf);
  const result = await fx.lint();
  if (result.isError) throw new Error(result.error);
  expect(result.coverage.Q3c.reasons).toContainEqual(expect.stringMatching(source === "unreadable vanilla"
    ? /LogOnly:.*dispatch not settled.*unreadable sources: scripts\/Game\/game\.c/
    : /LogOnly:.*(?:unresolved call|unknown effect of external call) GetGame/));
  expect(result.findings.filter((f) => f.rule === "Q3c")).toEqual([]);
});

it("follows pinned dependency edges, records missing members, and refuses conflicting paths", async () => {
  const fx = makeFixture();
  const a = "AAAAAAAAAAAAAAAA", b = "BBBBBBBBBBBBBBBB", c = "CCCCCCCCCCCCCCCC", missing = "DDDDDDDDDDDDDDDD";
  const guid = "4444444444444444";
  const deps = (id: string, ...children: string[]) => descriptor(id).replace("}", ` Dependencies {\n ${children.map((d) => `"${d}"`).join("\n ")}\n }\n}`);
  write(fx.crf, "addon.gproj", deps(CRF_GUID, a));
  write(fx.crf, "Refs.c", `const string GOOD = "{${guid}}Vehicles/Kept.et";\nconst string MISS = "{7777777777777777}Vehicles/Missing.et";`);
  commit(fx.crf);
  for (const [id, children, path, resource] of [
    [a, [a, b, missing, CRF_GUID], "Vehicles/Other.et", "5555555555555555"],
    [b, [a, LOBBY_GUID, "58D0FB3206B6F859"], "Vehicles/Kept.et", guid],
  ] as const) {
    write(fx.dir, `Workshop_${id}/addon.gproj`, deps(id, ...children));
    write(fx.dir, `Workshop_${id}/resourceDatabase.rdb`, rdbEntry(path, resource));
  }
  fx.readers.dependencies = readQaDependencies;
  const config = { workshopPath: fx.dir } as Config;
  const first = await fx.lint({}, config);
  if (first.isError) throw new Error(first.error);
  expect(first.findings.filter((f) => f.rule === "Q6")).toEqual([]);
  expect(first.coverage.Q6.reasons).toEqual([expect.stringContaining(`Refs.c:2: closure incomplete (${a} -> ${missing}: missing)`)]);
  expect(guard.opened.filter((p) => /addon\.gproj|resourceDatabase\.rdb/.test(p))).toHaveLength(4);
  write(fx.crf, "addon.gproj", deps(CRF_GUID, a, c));
  commit(fx.crf);
  write(fx.dir, `Workshop_${c}/addon.gproj`, descriptor(c));
  write(fx.dir, `Workshop_${c}/resourceDatabase.rdb`, rdbEntry("Vehicles/Conflict.et", guid));
  const conflict = await fx.lint({}, config);
  if (conflict.isError) throw new Error(conflict.error);
  expect(conflict.coverage.Q6.reasons).toContainEqual(expect.stringMatching(new RegExp(`Refs\\.c:1: conflicting paths.*${c}.*${b}`)));
  expect(conflict.findings.filter((f) => f.rule === "Q6")).toEqual([]);
});

it("never borrows a packed witness behind a loose dependency or uses an incomplete loose walk", async () => {
  const fx = makeFixture();
  const dep = "AAAAAAAAAAAAAAAA", malformed = "BBBBBBBBBBBBBBBB", noIndex = "CCCCCCCCCCCCCCCC";
  const resource = "4444444444444444";
  write(fx.crf, "addon.gproj", descriptor(CRF_GUID).replace("}", ` Dependencies {\n "${dep}"\n "${malformed}"\n "${noIndex}"\n }\n}`));
  write(fx.crf, "Refs.c", `const string REF = "{${resource}}Vehicles/Kept.et";`);
  commit(fx.crf);
  const workshop = join(fx.dir, "Workshop"), projects = join(fx.dir, "Projects");
  const shadow = `Packed_${dep}`;
  write(join(workshop, shadow), "addon.gproj", descriptor(dep));
  write(join(workshop, shadow), "resourceDatabase.rdb", rdbEntry("Vehicles/Kept.et", resource));
  write(join(workshop, `Invalid_${malformed}`), "addon.gproj", descriptor("9999999999999999"));
  write(join(workshop, `Empty_${noIndex}`), "addon.gproj", descriptor(noIndex));
  const loose = join(projects, "Loose");
  write(loose, "addon.gproj", descriptor(dep));
  fx.readers.dependencies = readQaDependencies;
  const config = { workshopPath: workshop, projectPath: projects } as Config;
  const first = await fx.lint({}, config);
  if (first.isError) throw new Error(first.error);
  expect(first.coverage.Q6.reasons).toEqual([expect.stringMatching(new RegExp(`${malformed}: descriptor unreadable.*${noIndex}: index unreadable`))]);
  expect(guard.opened.some((p) => p.includes(shadow))).toBe(false);
  write(loose, "Vehicles/Other.et", "GenericEntity {}");
  putMeta(loose, "Vehicles/Other.et", "5555555555555555");
  write(loose, "Vehicles/Kept.et", "GenericEntity {}");
  putMeta(loose, "Vehicles/Kept.et", resource);
  for (const denied of [join("Projects", "Loose", "Vehicles"), join("Projects", "Loose", "Vehicles", "Other.et.meta")]) {
    guard.denied.add(denied);
    const partial = await fx.lint({}, config);
    guard.denied.clear();
    if (partial.isError) throw new Error(partial.error);
    expect(partial.coverage.Q6.reasons).toContainEqual(expect.stringContaining(`${dep}: index unreadable`));
    expect(partial.findings.filter((f) => f.rule === "Q6")).toEqual([]);
  }
  guard.denied.add(join("Workshop", shadow, "resourceDatabase.rdb"));
  const brokenRdb = await fx.lint({}, { workshopPath: workshop } as Config);
  if (brokenRdb.isError) throw new Error(brokenRdb.error);
  expect(brokenRdb.coverage.Q6.reasons).toContainEqual(expect.stringContaining(`${dep}: index unreadable`));
});

it("reports a linked dependency RDB as index unreadable without opening the link or target", async (ctx) => {
  const fx = makeFixture();
  const dep = "AAAAAAAAAAAAAAAA", resource = "4444444444444444", path = "Vehicles/Kept.et";
  write(fx.crf, "addon.gproj", descriptor(CRF_GUID).replace("}", ` Dependencies {\n "${dep}"\n }\n}`));
  write(fx.crf, "Refs.c", `const string REF = "{${resource}}${path}";`);
  commit(fx.crf);
  const workshopPath = join(fx.dir, "Workshop");
  const packed = join(workshopPath, `Packed_${dep}`);
  const rdb = join(packed, "resourceDatabase.rdb");
  const witness = join(fx.dir, "witness.rdb");
  write(packed, "addon.gproj", descriptor(dep));
  const entry = rdbEntry(path, resource);
  fs.writeFileSync(witness, entry);
  try {
    fs.symlinkSync(witness, rdb, "file");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EPERM") return ctx.skip("file symlinks require privilege");
    throw e;
  }
  fx.readers.dependencies = readQaDependencies;
  const linked = await fx.lint({}, { workshopPath } as Config);
  if (linked.isError) throw new Error(linked.error);
  expect(linked.coverage.Q6.reasons).toEqual([
    expect.stringContaining(`closure incomplete (${CRF_GUID} -> ${dep}: index unreadable) for ${resource}`),
  ]);
  expect(linked.findings.filter((finding) => finding.rule === "Q6")).toEqual([]);
  const openedIndexes = () => guard.opened.filter((file) => file.endsWith(".rdb"));
  expect(openedIndexes()).toEqual([]);
  fs.unlinkSync(rdb);
  fs.writeFileSync(rdb, entry);
  expect(await fx.lint({}, { workshopPath } as Config)).toMatchObject({
    isError: false, coverage: { Q6: { state: "checked", reasons: [] } },
  });
  expect(openedIndexes()).toEqual([relative(fx.dir, rdb)]);
});

it("uses a unique stale pinned Name only as same-location evidence with an installed packed witness", async () => {
  const fx = makeFixture();
  const guid = "4444444444444444";
  const dir = `Workshop_${CRF_GUID}`;
  write(fx.crf, "addon.gproj", descriptor(CRF_GUID));
  write(fx.crf, "Kept.et", "GenericEntity {}");
  write(fx.crf, "Kept.et.meta", `MetaFileClass {\n Name "{${guid}}Moved.et"\n}\n`);
  write(fx.crf, "Refs.c", `const string SAME = "{${guid}}Kept.et";\nconst string OLD = "{${guid}}Moved.et";\nconst string OTHER = "{${guid}}Other.et";`);
  commit(fx.crf);
  write(fx.dir, `${dir}/addon.gproj`, descriptor(CRF_GUID));
  write(fx.dir, `${dir}/resourceDatabase.rdb`, rdbEntry("Kept.et", guid));
  fx.readers.dependencies = readQaDependencies;
  const config = { workshopPath: fx.dir } as Config;
  const result = await fx.lint({}, config);
  if (result.isError) throw new Error(result.error);
  expect(result.coverage.Q6.reasons).toEqual([
    expect.stringContaining("Refs.c:2:"), expect.stringContaining("Refs.c:3:"),
  ]);
  expect(result.findings.filter((f) => f.rule === "Q6")).toEqual([]);
  expect(guard.opened.filter((p) => p.endsWith("resourceDatabase.rdb"))).toEqual([join(dir, "resourceDatabase.rdb")]);
  write(fx.crf, "Broken.meta", "no identity");
  commit(fx.crf);
  const broken = await fx.lint({}, config);
  if (broken.isError) throw new Error(broken.error);
  expect(broken.coverage.Q6.reasons).toContainEqual(expect.stringContaining(`Refs.c:1: cannot verify ${guid}: Kept.et.meta: identity of Broken.meta`));
  expect(guard.opened.filter((p) => p.endsWith("resourceDatabase.rdb"))).toEqual([]);
});

it.each(["unreadable", "missing Name", "invalid UTF-8", "competing stale", "competing matching", "clean"])(
  "checks both pinned trees before resolving a stale Lobby Name: %s", async (scenario) => {
    const fx = makeFixture();
    const guid = "4444444444444444", target = "Kept.et", competitor = "Other.et";
    const packed = `Workshop_${LOBBY_GUID}`;
    write(fx.lobby, "addon.gproj", descriptor(LOBBY_GUID));
    write(fx.lobby, target, "GenericEntity {}");
    putMeta(fx.lobby, target, guid, "Moved.et");
    commit(fx.lobby);
    write(fx.dir, `${packed}/addon.gproj`, descriptor(LOBBY_GUID));
    write(fx.dir, `${packed}/resourceDatabase.rdb`, rdbEntry(target, guid));
    fx.readers.dependencies = readQaDependencies;
    const competing = scenario.startsWith("competing");
    const declared = scenario === "competing stale" ? "Old.et" : competitor;
    if (scenario !== "clean") {
      write(fx.crf, competitor, "GenericEntity {}");
      if (scenario === "missing Name") write(fx.crf, `${competitor}.meta`, "no identity");
      else if (scenario === "invalid UTF-8") write(fx.crf, `${competitor}.meta`, Buffer.from([0xff]));
      else putMeta(fx.crf, competitor, competing ? guid : "5555555555555555", declared);
      const base = commit(fx.crf);
      cmd(fx.crf, "update-ref", releaseRef, base);
    }
    write(fx.crf, "Refs.c", `const string SAME = "{${guid}}${target}";`);
    const head = commit(fx.crf);
    if (scenario === "unreadable") {
      const blob = cmd(fx.crf, "rev-parse", `${head}:${competitor}.meta`);
      fs.unlinkSync(join(fx.crf, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
    }
    const result = await fx.lint({}, { workshopPath: fx.dir } as Config);
    if (result.isError) throw new Error(result.error);
    expect(result.findings.filter((f) => f.rule === "Q6")).toEqual([]);
    if (scenario === "clean") {
      expect(result.coverage.Q6).toEqual({ state: "checked", reasons: [] });
      expect(guard.opened.filter((p) => p.endsWith("resourceDatabase.rdb")))
        .toEqual([join(packed, "resourceDatabase.rdb")]);
    } else {
      const detail = competing
        ? `GUID ${guid} is not unique: Lobby/${target}.meta (Name Moved.et) and CRF/${competitor}.meta (Name ${declared})`
        : `identity of ${competitor}.meta is unreadable or malformed in CRF`;
      const reasons = result.coverage.Q6.reasons.join(" ");
      expect(result.coverage.Q6.state).toBe("incomplete");
      expect(reasons).toContain(`Refs.c:1: cannot verify ${guid}:`);
      expect(reasons).toContain(`${target}.meta: ${detail}.`);
      expect(guard.opened.filter((p) => p.endsWith("resourceDatabase.rdb"))).toEqual([]);
    }
  },
);

it.each([
  ["missing location", "", "location blob Kept.et is missing or unreadable"],
  ["unreadable location", "Kept.et", "location blob Kept.et is missing or unreadable"],
  ["listed unreadable Name", "Moved.et", "Name path Moved.et is listed"],
  ["unreadable competitor", "Other.et.meta", "identity of Other.et.meta is unreadable"],
  ["duplicate GUID", "", "GUID 4444444444444444 is not unique"],
  ["no packed copy", "", "no installed packed index evidence"],
  ["other packed path", "", "no installed packed index evidence"],
] as const)("keeps a stale Name incomplete for %s", async (scenario, remove, reason) => {
  const fx = makeFixture();
  const guid = "4444444444444444";
  const dir = `Workshop_${CRF_GUID}`;
  write(fx.crf, "addon.gproj", descriptor(CRF_GUID));
  if (scenario !== "missing location") write(fx.crf, "Kept.et", "GenericEntity {}");
  if (remove === "Moved.et") write(fx.crf, remove, "GenericEntity { coords 1 2 3 }");
  if (remove === "Other.et.meta" || scenario === "duplicate GUID") {
    write(fx.crf, "Other.et", "GenericEntity { coords 4 5 6 }");
    putMeta(fx.crf, "Other.et", scenario === "duplicate GUID" ? guid : "5555555555555555");
  }
  write(fx.crf, "Kept.et.meta", `MetaFileClass {\n Name "{${guid}}Moved.et"\n}\n`);
  write(fx.crf, "Refs.c", `const string SAME = "{${guid}}Kept.et";`);
  const head = commit(fx.crf);
  if (remove) {
    const blob = cmd(fx.crf, "rev-parse", `${head}:${remove}`);
    fs.unlinkSync(join(fx.crf, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
  }
  if (scenario !== "no packed copy") {
    write(fx.dir, `${dir}/addon.gproj`, descriptor(CRF_GUID));
    write(fx.dir, `${dir}/resourceDatabase.rdb`, rdbEntry(scenario === "other packed path" ? "Moved.et" : "Kept.et", guid));
  }
  fx.readers.dependencies = readQaDependencies;
  const result = await fx.lint({}, { workshopPath: fx.dir } as Config);
  if (result.isError) throw new Error(result.error);
  expect(result.coverage.Q6.reasons).toContainEqual(expect.stringContaining(reason));
  expect(result.findings.find((f) => f.rule === "Q6" && f.file === "Refs.c")).toBeUndefined();
});

it("accepts a pinned Lobby prefab override and reports inherited model fields separately", async () => {
  const fx = makeFixture();
  const parent = "Prefabs/Base.et";
  write(fx.lobby, parent, `GenericEntity {\n Object "Models/Base.xob"\n LODFactors "20 15 10 1 1"\n Collider "saved"\n}\n`);
  putMeta(fx.lobby, parent, "AAAAAAAAAAAAAAAA");
  write(fx.lobby, "Models/Base.xob", "");
  putMeta(fx.lobby, "Models/Base.xob", "BBBBBBBBBBBBBBBB");
  commit(fx.lobby);
  write(fx.crf, "Prefabs/Override.et", `GenericEntity : "{AAAAAAAAAAAAAAAA}${parent}" {}\n`);
  putMeta(fx.crf, "Prefabs/Override.et", "CCCCCCCCCCCCCCCC");
  commit(fx.crf);
  const r = await fx.lint();
  if (r.isError) throw new Error(r.error);
  expect(r.clean).toBe(true);
  expect(r.findings).toMatchObject([{ rule: "Q8", level: "INFO", text: expect.stringContaining(
    "owner Lobby; model LOD count and collider presence unknown; prefab overrides: Prefabs/Base.et: GenericEntity.LODFactors 20 15 10 1 1; Prefabs/Base.et: GenericEntity.Collider saved",
  ) }]);
});

it("refuses an unspecified world among multiple candidates and accepts an explicit world", async () => {
  const fx = makeFixture();
  cleanWorld(fx);
  write(fx.crf, "Worlds/Test/Second.ent", "SubScene {}\n");
  commit(fx.crf);
  expect(await fx.lint()).toMatchObject({ isError: true, error: expect.stringMatching(/Select a world: .*Mission\.ent, .*Second\.ent/) });
  expect(await fx.lint({ world })).toMatchObject({ isError: false, header: { world } });
});

it("warns only on a 200-minute time limit across ten root Lobby baselines", async () => {
  const fx = makeFixture();
  cleanWorld(fx);
  const layer = (minutes: number, flag: number) => `GenericEntity Lobby : "{${lobbyMeta}}${lobbyEt}" {
 m_bLockUnusedSlots ${flag}
 m_bUseSafestartTimeLimit ${flag}
 m_iSafestartTimeLimit 15
 m_iTimeLimitMinutes ${minutes}
 m_bRespawnEnabled 0
 m_eRespawnMode 0
 m_bWaveRespawn 0
 m_iTimeToRespawn 60
}
`;
  for (let i = 0; i < 10; i++) {
    const p = `Worlds/Test/Corpus${i}`;
    write(fx.crf, `${p}.ent`, "SubScene {}\n");
    write(fx.crf, `${p}_Layers/_INIT.layer`, layer(75, i % 2));
    write(fx.crf, `Missions/Test/Corpus${i}.conf`, `SCR_MissionHeader {\n World "${p}.ent"\n}\n`);
    if (i === 0) {
      for (const file of [world, `${world}.meta`, init, model, `${model}.meta`]) fs.unlinkSync(join(fx.crf, file));
    }
    if (i === 9) write(fx.crf, "Worlds/Test/Alternate.ent", "SubScene {}\n");
    commit(fx.crf);
  }
  cmd(fx.crf, "update-ref", releaseRef, cmd(fx.crf, "rev-parse", "HEAD"));
  cleanWorld(fx);
  write(fx.crf, init, layer(200, 0));
  commit(fx.crf);
  const r = await fx.lint();
  if (r.isError) throw new Error(r.error);
  expect(r.coverage.Q9.state).toBe("checked");
  expect(r.corpus).toHaveLength(10);
  expect(new Set(r.corpus.map((row) => row.sha)).size).toBe(10);
  expect(r.findings.filter((f) => f.rule === "Q9" && f.level === "WARN")).toMatchObject([
    { text: "Time limit (minutes): 200; release values: 75." },
  ]);
});

it("resolves a class that a legacy typedef also names through its class, not the alias", async () => {
  const fx = makeFixture();
  const rplId = "sealed class RplId\n{\n\tprivate void RplId();\n\tprivate void ~RplId();\n\n\tstatic proto RplId Invalid();\n\tproto external bool IsValid();\n}\n";
  const files: Record<string, string> = { "scripts/Core/generated/Replication/RplId.c": rplId, "scripts/Core/proto/EnNetwork.c": "typedef int RplId;\n" };
  fx.readers.game = () => ({ paths: Object.keys(files), text: (p) => files[p], resources: () => new Map(), completeResourceIndex: true });
  fx.readers.apiClass = (_config, name) => name === "RplId" ? { name: "RplId", parents: [], methods: [{ name: "IsValid", returnType: "proto external bool" }],
    staticMethods: [{ name: "Invalid", returnType: "static proto RplId" }] } as never : undefined;
  write(fx.crf, "Action.c", "class Action {\n bool CanBeShownScript() { return true; }\n}\n");
  cmd(fx.crf, "update-ref", releaseRef, commit(fx.crf));
  write(fx.crf, "Action.c", "class Action {\n bool CanBeShownScript() { RplId id = RplId.Invalid(); return id.IsValid(); }\n}\n");
  commit(fx.crf);
  const r = await fx.lint();
  if (r.isError) throw new Error(r.error);
  expect(r.coverage.Q2c.reasons).toEqual([]);
});

const briefingFixture = (fx: ReturnType<typeof makeFixture>, briefing: string[], placed: [string, string, number][]) => {
  cleanWorld(fx);
  const guids = new Map<string, string>();
  for (const [name] of placed) {
    const path = `Prefabs/Vehicles/${name}.et`;
    if (guids.has(path)) continue;
    const guid = (0x7100000000000000n + BigInt(guids.size)).toString(16).toUpperCase();
    guids.set(path, guid);
    write(fx.crf, path, "GenericEntity {}\n");
    putMeta(fx.crf, path, guid);
  }
  const spawners = placed.flatMap(([name, side, n]) => Array.from({ length: n }, (_, i) => {
    const path = `Prefabs/Vehicles/${name}.et`;
    return `COA_VehicleSpawner ${name}_${side}_${i} {\n m_sFactionKey "${side}"\n m_rVehicle "{${guids.get(path)}}${path}"\n}\n`;
  }));
  write(fx.crf, init, `GenericEntity Lobby : "{${lobbyMeta}}${lobbyEt}" {
 m_aMissionDescriptors {
${briefing.map((text, i) => `  COA_MissionDescriptor "{400000000000000${i + 1}}" {\n   m_sTextData "${text}"\n  }\n`).join("")} }
}
${spawners.join("")}`);
  commit(fx.crf);
};

it("matches plural briefing items and keeps an unproven note incomplete", async () => {
  const fx = makeFixture();
  briefingFixture(fx, ["BLUFOR Assets: 3x PBR (one spare), 2x transport sampans, 105 mm battery", "OPFOR Assets: 2x gunboat sampans"],
    [["Patrol_PBR_Mk2", "BLUFOR", 3], ["Boat_Sampan_Transport", "BLUFOR", 2], ["Boat_Sampan_Cargo_MG", "OPFOR", 1], ["Boat_Sampan_Small_MG", "OPFOR", 1]]);
  const r = await fx.lint();
  if (r.isError) throw new Error(r.error);
  expect(r.findings.filter((f) => f.rule === "Q5" && !f.summary)).toEqual([]);
  expect(r.coverage.Q5.reasons).toEqual([expect.stringContaining("briefing note not checked: PBR (one spare)")]);
  expect(r.findings).toContainEqual(expect.objectContaining({ rule: "Q5", summary: true, text: expect.stringContaining("7 boats placed against 7 explicitly counted") }));
});

it("keeps a note that names a placed vehicle, never matches an empty item, and still reports other mismatches", async () => {
  const fx = makeFixture();
  briefingFixture(fx, ["BLUFOR Assets: 2x M113 (ambulance), 1x (spare), 1x PBR (one spare)", "OPFOR Assets: 3x transport sampans"],
    [["M113_Ambulance", "BLUFOR", 2], ["M113_Cargo", "BLUFOR", 1], ["Patrol_PBR", "BLUFOR", 1], ["Boat_Sampan_Transport", "OPFOR", 2], ["Boat_Sampan_Cargo", "OPFOR", 1]]);
  const r = await fx.lint();
  if (r.isError) throw new Error(r.error);
  expect(r.findings.filter((f) => f.rule === "Q5" && !f.summary).map((f) => f.text).sort()).toEqual([
    "BLUFOR (spare): 0 placed, 1 declared.", "BLUFOR M113_Cargo: no matching asset count", "OPFOR Boat_Sampan_Cargo: no matching asset count",
    "OPFOR transport sampans: 2 placed, 3 declared.",
  ]);
  expect(r.coverage.Q5.reasons).toEqual([expect.stringContaining("briefing note not checked: (spare)"), expect.stringContaining("briefing note not checked: PBR (one spare)")]);
});

it.each([
  ["a note-only item", "BLUFOR Assets: 1x (PBR)", [["Patrol_PBR", "BLUFOR", 1]], ["BLUFOR (PBR): 0 placed, 1 declared.", "BLUFOR Patrol_PBR: no matching asset count"], []],
  ["a plural vehicle note", "BLUFOR Assets: 1x M113 (ambulances)", [["M113_Ambulance", "BLUFOR", 1], ["M113_Cargo", "BLUFOR", 1]], ["BLUFOR M113_Cargo: no matching asset count"], []],
  ["a note with a comma", "BLUFOR Assets: 1x PBR (one spare, no crew)", [["Patrol_PBR", "BLUFOR", 1]], [], ["PBR (one spare, no crew)"]],
  ["two notes", "BLUFOR Assets: 1x M113 (ambulance) (one spare)", [["M113_Ambulance", "BLUFOR", 1], ["M113_Cargo", "BLUFOR", 1]], ["BLUFOR M113_Cargo: no matching asset count"], ["M113 (ambulance) (one spare)"]],
] as const)("handles briefing notes: %s", async (_name, line, placed, findings, notes) => {
  const fx = makeFixture();
  briefingFixture(fx, [line], placed.map((p) => [...p]) as [string, string, number][]);
  const r = await fx.lint();
  if (r.isError) throw new Error(r.error);
  expect(r.findings.filter((f) => f.rule === "Q5" && !f.summary).map((f) => f.text).sort()).toEqual([...findings]);
  expect(r.coverage.Q5.reasons).toEqual(notes.map((n) => expect.stringContaining(`briefing note not checked: ${n}`)));
});

it("attributes an added copy of an identical unnamed placement to its own line", async () => {
  const fx = makeFixture();
  briefingFixture(fx, ["BLUFOR Assets: 1x PBR"], [["Patrol_PBR", "BLUFOR", 1]]);
  cmd(fx.crf, "update-ref", releaseRef, cmd(fx.crf, "rev-parse", "HEAD"));
  const layer = fs.readFileSync(join(fx.crf, init), "utf8");
  const spawner = layer.slice(layer.indexOf("COA_VehicleSpawner"));
  write(fx.crf, init, layer + spawner);
  commit(fx.crf);
  const r = await fx.lint();
  if (r.isError) throw new Error(r.error);
  expect(r.findings.filter((f) => f.rule === "Q5" && !f.summary).map((f) => f.text)).toEqual(["BLUFOR PBR: 2 placed, 1 declared."]);
});

it("counts an added unnamed group member whose line cannot be located as a change in its layer", async () => {
  const fx = makeFixture();
  cleanWorld(fx);
  const path = "Prefabs/Vehicles/Patrol_PBR.et";
  write(fx.crf, path, "GenericEntity {}\n");
  putMeta(fx.crf, path, "7200000000000001");
  const member = ` {\n  m_sFactionKey "BLUFOR"\n  m_rVehicle "{7200000000000001}${path}"\n }\n`;
  const layer = (members: number) => `GenericEntity Lobby : "{${lobbyMeta}}${lobbyEt}" {
 m_aMissionDescriptors {
  COA_MissionDescriptor "{4000000000000001}" {
   m_sTextData "BLUFOR Assets: 1x PBR"
  }
 }
}
$grp COA_VehicleSpawner {
${member.repeat(members)}}
`;
  write(fx.crf, init, layer(1));
  cmd(fx.crf, "update-ref", releaseRef, commit(fx.crf));
  write(fx.crf, init, layer(2));
  commit(fx.crf);
  const r = await fx.lint();
  if (r.isError) throw new Error(r.error);
  expect(r.findings.filter((f) => f.rule === "Q5" && !f.summary).map((f) => f.text)).toEqual(["BLUFOR PBR: 2 placed, 1 declared."]);
});

it("leaves a briefing with nested notes unchecked instead of matching it", async () => {
  const fx = makeFixture();
  briefingFixture(fx, ["BLUFOR Assets: 1x (PBR (Patrol))"], [["Patrol_PBR", "BLUFOR", 1]]);
  const r = await fx.lint();
  if (r.isError) throw new Error(r.error);
  expect(r.findings.filter((f) => f.rule === "Q5" && !f.summary)).toEqual([]);
  expect(r.coverage.Q5.reasons).toEqual([expect.stringContaining("briefing note not checked: 1x (PBR (Patrol))")]);
});

it("reports a PR asset that nothing placed", async () => {
  const fx = makeFixture();
  briefingFixture(fx, ["BLUFOR Assets: 1x PBR"], [["Patrol_PBR", "BLUFOR", 1]]);
  const r = await fx.lint({ prText: "BLUFOR Assets: 1x PBR, 1x M113" });
  if (r.isError) throw new Error(r.error);
  expect(r.findings.filter((f) => f.rule === "Q5" && !f.summary).map((f) => [f.comparison, f.text]))
    .toEqual([["PR", "BLUFOR M113: 0 placed, 1 declared."]]);
});

it("leaves the count of an item with an ambiguous placement to the ambiguity finding", async () => {
  const fx = makeFixture();
  briefingFixture(fx, ["BLUFOR Assets: 1x M113, 1x M113 (ambulance)"], [["M113_Cargo", "BLUFOR", 1], ["M113_Ambulance", "BLUFOR", 1]]);
  const r = await fx.lint({ prText: "BLUFOR Assets: 1x M113, 1x M113 (ambulance)" });
  if (r.isError) throw new Error(r.error);
  expect(r.findings.filter((f) => f.rule === "Q5" && !f.summary && f.comparison === "PR").map((f) => f.text)).toEqual(["BLUFOR M113_Ambulance: ambiguous asset name"]);
  expect(r.coverage["Q5 PR"].reasons).toEqual([expect.stringContaining("ambiguous placements may fill BLUFOR M113 (ambulance)")]);
});

it("still reports a definite over-placement next to an unchanged ambiguous placement", async () => {
  const fx = makeFixture();
  briefingFixture(fx, ["BLUFOR Assets: 3x M113"], [["M113_Cargo", "BLUFOR", 2], ["M113_Ambulance", "BLUFOR", 1]]);
  cmd(fx.crf, "update-ref", releaseRef, cmd(fx.crf, "rev-parse", "HEAD"));
  write(fx.crf, init, fs.readFileSync(join(fx.crf, init), "utf8").replace("3x M113", "1x M113, 2x M113 (ambulance)"));
  commit(fx.crf);
  const r = await fx.lint();
  if (r.isError) throw new Error(r.error);
  expect(r.clean).toBe(false);
  expect(r.findings.filter((f) => f.rule === "Q5" && !f.summary).map((f) => f.text).sort()).toEqual(["BLUFOR M113: 2 placed, 1 declared.", "BLUFOR M113_Ambulance: ambiguous asset name"]);
});

it("reports an unchanged ambiguous placement when the briefing that makes it ambiguous changed", async () => {
  const fx = makeFixture();
  briefingFixture(fx, ["BLUFOR Assets: 2x M113, 1x HMMWV"], [["M113_Cargo", "BLUFOR", 1], ["HMMWV_Ambulance", "BLUFOR", 1], ["M113_Ambulance", "BLUFOR", 1]]);
  cmd(fx.crf, "update-ref", releaseRef, cmd(fx.crf, "rev-parse", "HEAD"));
  write(fx.crf, init, fs.readFileSync(join(fx.crf, init), "utf8").replace("2x M113, 1x HMMWV", "1x M113, 1x Ambulance"));
  commit(fx.crf);
  const r = await fx.lint();
  if (r.isError) throw new Error(r.error);
  expect(r.clean).toBe(false);
  expect(r.findings.filter((f) => f.rule === "Q5" && !f.summary).map((f) => f.text)).toEqual(["BLUFOR M113_Ambulance: ambiguous asset name"]);
});

it("reports a placement for a side the PR text leaves out", async () => {
  const fx = makeFixture();
  briefingFixture(fx, ["BLUFOR Assets: 1x PBR", "OPFOR Assets: 1x M113"], [["Patrol_PBR", "BLUFOR", 1], ["M113_Cargo", "OPFOR", 1]]);
  cmd(fx.crf, "update-ref", releaseRef, cmd(fx.crf, "rev-parse", "HEAD"));
  write(fx.crf, init, fs.readFileSync(join(fx.crf, init), "utf8") + "\n");
  commit(fx.crf);
  expect(await fx.lint({ prText: "BLUFOR Assets: 1x PBR\nOPFOR Assets: **1x M113**" })).toMatchObject({ clean: true });
  const r = await fx.lint({ prText: "BLUFOR Assets: 1x PBR" });
  if (r.isError) throw new Error(r.error);
  expect(r.findings.filter((f) => f.rule === "Q5" && !f.summary).map((f) => [f.comparison, f.text]))
    .toEqual([["PR", "OPFOR M113_Cargo: no matching asset count"]]);
});

it("reports placements left without a count when a briefing line is removed", async () => {
  const fx = makeFixture();
  briefingFixture(fx, ["BLUFOR Assets: 1x PBR", "BLUFOR Assets: 1x M113"], [["Patrol_PBR", "BLUFOR", 1], ["M113_Cargo", "BLUFOR", 1]]);
  cmd(fx.crf, "update-ref", releaseRef, cmd(fx.crf, "rev-parse", "HEAD"));
  write(fx.crf, init, fs.readFileSync(join(fx.crf, init), "utf8").replace("BLUFOR Assets: 1x M113", "Transport"));
  commit(fx.crf);
  const r = await fx.lint();
  if (r.isError) throw new Error(r.error);
  expect(r.clean).toBe(false);
  expect(r.findings.filter((f) => f.rule === "Q5" && !f.summary).map((f) => f.text)).toEqual(["BLUFOR M113_Cargo: no matching asset count"]);
});

it("reports a count when an unchanged asset line moves into the descriptor text", async () => {
  const fx = makeFixture();
  briefingFixture(fx, ["Transport"], [["Patrol_PBR", "BLUFOR", 2]]);
  const layer = fs.readFileSync(join(fx.crf, init), "utf8");
  write(fx.crf, init, layer.replace('m_sTextData "Transport"', 'm_sTitle "BLUFOR Assets: 1x PBR"\n   m_sTextData "Transport"'));
  cmd(fx.crf, "update-ref", releaseRef, commit(fx.crf));
  write(fx.crf, init, layer.replace('m_sTextData "Transport"', 'm_sTitle "Transport"\n   m_sTextData "BLUFOR Assets: 1x PBR"'));
  commit(fx.crf);
  const r = await fx.lint();
  if (r.isError) throw new Error(r.error);
  expect(r.findings.filter((f) => f.rule === "Q5" && !f.summary).map((f) => f.text)).toEqual(["BLUFOR PBR: 2 placed, 1 declared."]);
});

it("prints markdown findings by level and coverage as one short line per rule", () => {
  const site = { rev: "head" as const };
  const md = formatQaLint({
    isError: false, clean: false, corpus: [],
    header: { clone: "c", head: "h", base: "b", headDate: "", baseDate: "", refs: [], freshness: "fresh", lobby: "l" } as never,
    coverage: { Q1: { state: "checked", reasons: [] }, Q6: { state: "incomplete", reasons: ["r1", "r2", "r3", "r4"] } },
    findings: [
      { rule: "Q8", level: "INFO", file: "m.xob", count: 1, text: "model", ...site },
      { rule: "Q5", level: "WARN", file: "w.layer", line: 7, count: 1, text: "two\nlines", comparison: "PR", ...site },
      { rule: "Q4", level: "FAIL", file: "a.c", line: 3, count: 1, text: "test code", ...site },
    ],
  } as never, "markdown");
  const lines = md.split("\n");
  const at = (t: string) => lines.indexOf(t);
  expect(at("- FAIL Q4 a.c:3: test code")).toBeGreaterThan(-1);
  expect(at("- WARN Q5 PR w.layer:7: two lines")).toBeGreaterThan(at("- FAIL Q4 a.c:3: test code"));
  expect(at("- INFO Q8 m.xob: model")).toBeGreaterThan(at("- WARN Q5 PR w.layer:7: two lines"));
  expect(lines).toContain("- Q1: checked");
  expect(lines).toContain("- Q6: incomplete (4 reasons): r1; r2; r3");
  expect(md).not.toContain("r4");
  expect(md).not.toContain('{"rule"');
  const tricky = formatQaLint({ isError: false, clean: false, corpus: [], header: { head: "h", base: "b", freshness: "fresh" } as never, coverage: {},
    findings: ["a![.c", "b.c", "z](image.png).c"].map((file) => ({ rule: "Q1", level: "FAIL", file, count: 1, text: "log", ...site })) } as never, "markdown");
  expect(tricky).toContain("- FAIL Q1 a\\!\\[.c: log");
  expect(tricky).toContain("- FAIL Q1 b.c: log");
  expect(tricky).toContain("- FAIL Q1 z\\]\\(image.png\\).c: log");
  const header = formatQaLint({ isError: false, clean: false, corpus: [], coverage: {}, findings: [{ rule: "Q1", level: "FAIL", file: "a\r\r---\r\rFake.c", count: 1, text: "log", ...site }],
    header: { head: "h", base: "b", world: "Worlds/![p](i.png).ent", freshness: "fresh" } } as never, "markdown");
  expect(header).toContain("world Worlds/\\!\\[p\\]\\(i.png\\).ent");
  expect(header).toContain("- FAIL Q1 a --- Fake.c: log");
  expect(formatQaLint({ isError: true, error: "Several worlds: ![x](y)\r\r---" } as never, "markdown")).toBe("Several worlds: \\!\\[x\\]\\(y\\)\n\n\\---");
  expect(formatQaLint({ isError: true, error: "Worlds:\n1. A.ent\n1) B.ent" } as never, "markdown")).toBe("Worlds:\n1\\. A.ent\n1\\) B.ent");
});

it("reuses a script parse only for the same file and content", () => {
  const a = parseScript("Cache/A.c", "class CacheA {\n void Run() {}\n}\n");
  expect(parseScript("Cache/A.c", "class CacheA {\n void Run() {}\n}\n")).toBe(a);
  expect(parseScript("Cache/A.c", "class CacheB {\n}\n").classes.map((c) => c.name)).toEqual(["CacheB"]);
  expect(parseScript("Cache/C.c", "class CacheA {\n void Run() {}\n}\n").classes[0].file).toBe("Cache/C.c");
});

it("reads sibling mission headers in one object batch", async () => {
  const fx = makeFixture();
  briefingFixture(fx, ["BLUFOR Assets: 1x PBR"], [["Patrol_PBR", "BLUFOR", 1]]);
  const runner = vi.spyOn(fx.readers, "git");
  const batches = async () => {
    runner.mockClear();
    await fx.lint();
    return runner.mock.calls.filter(([, argv]) => argv.includes("cat-file")).length;
  };
  const first = await batches();
  for (let i = 0; i < 20; i++) write(fx.crf, `Missions/Test/Other_${i}.conf`, `SCR_MissionHeader {\n World "{1111111111111111}Worlds/Other/World_${i}.ent"\n}\n`);
  commit(fx.crf);
  expect(await batches() - first).toBeLessThan(3);
});
