import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { TOOL_TABLE } from "../../src/http/allowlist.js";
import { git } from "../../src/release/git.js";
import { buildReport, parseToolTable, readBuildRecord } from "../../src/utils/build-report.js";
import { HeldError, hold } from "../../src/utils/held-files.js";

vi.mock("../../src/release/git.js", async importOriginal => {
  const real = await importOriginal<typeof import("../../src/release/git.js")>();
  return { ...real, git: vi.fn(real.git) };
});
vi.mock("../../src/utils/held-files.js", async importOriginal => {
  const real = await importOriginal<typeof import("../../src/utils/held-files.js")>();
  return { ...real, hold: vi.fn(real.hold) };
});

const repo = fileURLToPath(new URL("../../", import.meta.url));
const src = readFileSync(join(repo, "src/http/allowlist.ts"), "utf8");
const expected = TOOL_TABLE.map(({ name, lane, writes }) => [name, lane === "lifted" ? `${lane}: ${writes}` : lane] as const)
  .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
const lanes = ["W1", "W2", "W3", "W4"];
const row = (name: string, column: string) => `      ["${name}", "${column}"],`;
const table = (...rows: string[]) => src.replace(/^      \["addon_deps"[\s\S]*?(?=^    \] as )/m, rows.join("\n") + "\n");
const basicTable = table(row("tool", "read"));
const stamp = (version = "0.14.2", commit = "7654321", tools = [["tool", "read"]]) => ({
  version, commit, builtAt: "2026-12-05T11:00:00Z", tools,
});
const record = (build: unknown = stamp(), host = "site-a", pc = "pc-a") => ({
  host, pc, mcpJs: "X:\\deploy\\index.js", writtenAt: "2026-12-05T12:00:00Z", lanes, build,
});
const sha = "0123456789abcdef0123456789abcdef01234567";
const ref = "integration/stable";
const guards = ["--no-lazy-fetch", "-c", "protocol.allow=never"];
const date = "2026-12-05T10:00:00Z";
let root: string;

function fixture(name: string, data: unknown = record()) {
  const file = join(root, name);
  writeFileSync(file, JSON.stringify(data));
  return file;
}
function gitStub(options: { pkg?: string | Error; table?: string | Error; resolve?: Error; date?: Error } = {}) {
  vi.mocked(git).mockImplementation((_dir, args) => {
    const reading = ({
      "rev-parse": options.resolve ?? `${sha}\n`,
      [`show ${sha}:package.json`]: options.pkg ?? '{"version":"0.14.2"}',
      [`show ${sha}:src/http/allowlist.ts`]: options.table ?? basicTable,
      "log": options.date ?? `${date}\n`,
    } as Record<string, string | Error>)[args[3] === "show" ? `show ${args[4]}` : args[3]];
    if (reading === undefined || reading instanceof Error) throw reading ?? new Error("unexpected git arguments");
    return reading;
  });
}
function report(buildRecords: string[], integrationRef: string | undefined = ref, laneNames: string[] | null = lanes) {
  return buildReport({ buildRecords, integrationRef: integrationRef || undefined, laneNames: laneNames ?? undefined }, () => true);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "build-report-"));
  vi.mocked(hold).mockClear();
  vi.mocked(git).mockReset();
  gitStub();
});
afterEach(() => vi.unstubAllEnvs());

it("A1 writes the full sorted and unique tool table into the build stamp", () => {
  const built = JSON.parse(readFileSync(join(repo, "dist/build-info.json"), "utf8"));
  expect(built.tools).toEqual(expected);
  expect(new Map(built.tools).size).toBe(expected.length);
  expect(new Map(built.tools).get("env_check")).toBe("read");
});

it("A2 parses the current table and refuses a reformatted row, duplicate, absent block and empty block", () => {
  expect(parseToolTable(src)).toEqual(new Map(expected));
  expect(parseToolTable(src.replace('["env_check", "read"]', '["env_check","read"]'))).toBeUndefined();
  expect(parseToolTable(table(row("tool", "none"), row("tool", "read")))).toBeUndefined();
  expect(parseToolTable(row("tool", "read"))).toBeUndefined();
  expect(parseToolTable(table())).toBeUndefined();
});

it("A3 prints exact additions, removals and column changes once per build", async () => {
  gitStub({ table: table(row("removed", "read"), row("changed", "lifted: net only")) });
  const build = stamp("0.14.2", "7654321", [["added", "read"], ["changed", "read"]]);
  const lines = await report([fixture("one", record(build)), fixture("two", record(build, "site-b", "pc-b"))]);
  expect(lines.filter(l => l.startsWith("  "))).toEqual(["  +added", "  changed: lifted: net only -> read", "  -removed"]);
});

it("A4 parses the report variables and keeps validated lane names", () => {
  const file = fixture("lanes", { W1: { exe: "one.exe", netApiPort: 5775 }, W2: { exe: "two.exe", netApiPort: 5776 } });
  vi.stubEnv("ENFUSION_WORKBENCH_LANE", "W1");
  vi.stubEnv("ENFUSION_LANES_FILE", file);
  vi.stubEnv("ENFUSION_BUILD_RECORDS", " X:\\build\\one.json ;; Y:\\build\\two.json; ");
  vi.stubEnv("ENFUSION_INTEGRATION_REF", ref);
  expect(loadConfig()).toMatchObject({
    laneNames: ["W1", "W2"], buildRecords: ["X:\\build\\one.json", "Y:\\build\\two.json"], integrationRef: ref,
  });
});

it.each([
  ["ENFUSION_BUILD_RECORDS", "relative.json"],
  ["ENFUSION_BUILD_RECORDS", "\\\\example\\share\\build.json"],
  ["ENFUSION_BUILD_RECORDS", "\\\\?\\X:\\build.json"],
  ["ENFUSION_INTEGRATION_REF", "-x"],
  ["ENFUSION_INTEGRATION_REF", "a..b"],
  ["ENFUSION_INTEGRATION_REF", "a b"],
])("A4 refuses %s = %s", (key, value) => {
  vi.stubEnv("ENFUSION_WORKBENCH_LANE", undefined);
  vi.stubEnv("ENFUSION_BUILD_RECORDS", undefined);
  vi.stubEnv("ENFUSION_INTEGRATION_REF", undefined);
  vi.stubEnv(key, value);
  expect(() => loadConfig()).toThrow(key);
});

it("I1 gives just one not configured line", async () => {
  expect(await report([], "")).toEqual(["- Build report not configured"]);
  expect(git).not.toHaveBeenCalled();
  expect(hold).not.toHaveBeenCalled();
});

it("I2 reads records only or the ref only without adding verdicts or diffs", async () => {
  const lines = await report([fixture("one")], "");
  expect(lines.join("\n")).toContain("pc-a (site-a) | W1 | 0.14.2+7654321");
  expect(lines.join("\n")).not.toMatch(/BEHIND|UNVERIFIED|diff/);
  expect(git).not.toHaveBeenCalled();
  expect(await report([])).toEqual([`- local integration ref ${ref}: 0.14.2+01234567, committed ${date}`]);
});

it("I3 shows eight clean lane rows and no diff at the integration build", async () => {
  const build = stamp("0.14.2", "01234567");
  const lines = await report([fixture("a", record(build)), fixture("b", record(build, "site-b", "pc-b"))]);
  expect(lines.filter(l => / \| W[1-4] \| 0\.14\.2\+01234567, built .* \| recorded /u.test(l))).toHaveLength(8);
  expect(lines.join("\n")).not.toMatch(/BEHIND|UNVERIFIED|duplicate host|NOT RECORDED|diff|\n  /);
});

it.each([["0.14.1", "0.14.2"], ["0.15.9", "0.16.0"]])("I4 flags %s behind %s", async (deployed, version) => {
  gitStub({ pkg: JSON.stringify({ version }) });
  expect((await report([fixture("one", record(stamp(deployed)))])).filter(l => l.endsWith("BEHIND"))).toHaveLength(4);
});

it("I5 shows different commits and higher releases without a version flag", async () => {
  const paths = [fixture("a"), fixture("b", record(stamp("0.15.0", "9999999"), "site-b", "pc-b"))];
  const text = (await report(paths)).join("\n");
  expect(text).toContain("0.14.2+7654321");
  expect(text).toContain("0.15.0+9999999");
  expect(text).not.toMatch(/BEHIND|UNVERIFIED/);
});

it.each([
  ["unknown commit", stamp("0.14.1", "unknown")],
  ["dirty commit", stamp("0.14.1", "7654321-dirty")],
  ["null stamp", null],
  ["bad version", stamp("0.14.1-custom")],
])("I6 marks %s UNVERIFIED and never BEHIND", async (_label, build) => {
  const lines = await report([fixture("one", record(build))]);
  expect(lines.filter(l => l.endsWith("UNVERIFIED"))).toHaveLength(4);
  expect(lines.join("\n")).not.toContain("BEHIND");
});

it("I7 reports a legacy stamp's missing table without suppressing BEHIND", async () => {
  const { tools: _tools, ...legacy } = stamp("0.14.1");
  const lines = await report([fixture("one", record(legacy))]);
  expect(lines.join("\n")).toContain("BEHIND");
  expect(lines).toContain("  tool diff unavailable: not stamped");
});

it.each([
  ["missing", "missing", undefined],
  ["folder", "not a regular file", undefined],
  ["oversized", "too large", { ...record(), host: "x".repeat(70 * 1024) }],
  ["bad JSON", "invalid JSON", Buffer.from("{bad")],
  ["invalid UTF-8", "invalid UTF-8", Buffer.from([0xc3, 0x28])],
  ["BOM", "invalid JSON", Buffer.from(`\uFEFF${JSON.stringify(record())}`)],
  ["missing field", "missing or invalid field", { ...record(), mcpJs: undefined }],
  ["extra field", "unexpected field", { ...record(), secret: "DONT_PRINT_ME" }],
  ["extra build field", "unexpected field", record({ ...stamp(), secret: "DONT_PRINT_ME" })],
  ["duplicate tool", "duplicate tool", record(stamp("0.14.2", "7654321", [["tool", "read"], ["tool", "none"]]))],
  ["invalid tuple", "invalid tools", record({ ...stamp(), tools: [["tool"]] })],
  ["bad lane", "invalid lanes", { ...record(), lanes: ["W1", "bad lane"] }],
  ["duplicate lane", "invalid lanes", { ...record(), lanes: ["W1", "W1"] }],
  ["too many lanes", "invalid lanes", { ...record(), lanes: Array.from({ length: 17 }, (_, i) => `W${i}`) }],
])("I8 refuses %s and still reports the next record", async (name, reason, data) => {
  const bad = join(root, "bad");
  if (name === "folder") mkdirSync(bad);
  else if (Buffer.isBuffer(data)) writeFileSync(bad, data);
  else if (data !== undefined) fixture("bad", data);
  const text = (await report([bad, fixture("good")])).join("\n");
  expect(text).toContain(`NOT RECORDED: ${reason}`);
  expect(text).toContain("pc-a (site-a) | W4 | 0.14.2+7654321");
  expect(text).not.toContain("DONT_PRINT_ME");
});

it("I9 marks an omitted expected lane and says when the inventory is not checked", async () => {
  const path = fixture("one", { ...record(), lanes: ["W1", "W2", "W4"] });
  expect((await report([path])).join("\n")).toContain("W3: NOT RECORDED: not in record");
  const text = (await report([path], ref, null)).join("\n");
  expect(text).toContain("Lane inventory not checked");
  expect(text).not.toContain("W3");
});

it.each(["mapped", "subst"])("I10 rejects a %s drive before opening its path", async () => {
  const path = fixture("one");
  const probe = vi.fn(() => false);
  const lines = await buildReport({ buildRecords: [path], laneNames: lanes }, probe);
  expect(probe).toHaveBeenCalledWith(parse(path).root);
  expect(lines.join("\n")).toContain("NOT RECORDED: path not local");
  expect(hold).not.toHaveBeenCalled();
});

it("I10 refuses a junction ancestor even when the record behind it exists", async () => {
  mkdirSync(join(root, "real"));
  fixture("real/one");
  const link = join(root, "link");
  symlinkSync(join(root, "real"), link, "junction");
  expect((await report([join(link, "one")])).join("\n")).toContain("NOT RECORDED: path not local");
});

it.skipIf(process.platform !== "win32")("I10 accepts a record on the real local fixed temp drive", async () => {
  await expect(readBuildRecord(fixture("one"))).resolves.toEqual(record());
});

it.each([
  ["missing", new Error("git show failed")],
  ["unparseable", "{ not a table"],
])("I11 leaves the version verdict intact with a %s ref table", async (_label, source) => {
  gitStub({ table: source });
  const lines = await report([fixture("one", record(stamp("0.14.1")))]);
  expect(lines.join("\n")).toContain("BEHIND");
  expect(lines).toContain("  tool diff unavailable: unreadable at ref");
  expect(lines.join("\n")).not.toContain("no differences");
});

it("I11 still gives a diff with malformed or missing ref package metadata", async () => {
  const path = fixture("one", record(stamp("0.14.1", "7654321", [])));
  for (const pkg of ["{invalid", new Error("no package")]) {
    gitStub({ pkg });
    const lines = await report([path]);
    expect(lines.join("\n")).toContain("UNVERIFIED");
    expect(lines.join("\n")).not.toContain("BEHIND");
    expect(lines).toContain("  -tool");
  }
});

it("A7 pins one SHA and passes only the exact guarded argument lists to git", async () => {
  await report([fixture("one", { ...record(), mcpJs: "X:\\poison\\index.js", host: "--ignored" })]);
  expect(vi.mocked(git).mock.calls).toEqual([
    [repo, [...guards, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`]],
    [repo, [...guards, "show", `${sha}:package.json`]],
    [repo, [...guards, "show", `${sha}:src/http/allowlist.ts`]],
    [repo, [...guards, "log", "-1", "--format=%cI", sha]],
  ]);
});

it.each([
  ["unresolved commit", "could not resolve"],
  ["no git", "spawn git ENOENT"],
  ["timeout", "spawn git ETIMEDOUT"],
])("I12/I14 %s marks every lane unverified and blocks both comparisons", async (_label, error) => {
  gitStub({ resolve: new Error(error + "\nnot this line") });
  const lines = await report([fixture("one", record(stamp("0.14.1", "7654321", [])))]);
  const text = lines.join("\n");
  expect(text).toContain(`unavailable: ${error}`);
  const laneRows = lines.filter(line => line.includes(" | recorded "));
  expect(laneRows.map(line => line.split(" | ")[1])).toEqual(lanes);
  for (const line of laneRows) expect(line).toMatch(/ \| UNVERIFIED \(integration ref unavailable\)$/);
  expect(text).not.toMatch(/not this line|BEHIND|diff|\n  /);
  expect(git).toHaveBeenCalledTimes(1);
});

it.each([new HeldError("parent could not be held (Windows error 32)"), null])(
  "I15 handles a rejected parent hold in the reader and keeps the next record (%s)", async error => {
    const bad = fixture("bad");
    vi.mocked(hold).mockRejectedValueOnce(error);
    await expect(readBuildRecord(bad, () => true)).resolves.toEqual({ error: "unreadable" });
    expect(hold).toHaveBeenLastCalledWith(dirname(bad));
    vi.mocked(hold).mockRejectedValueOnce(error);
    const text = (await report([bad, fixture("good")])).join("\n");
    expect(text).toContain("NOT RECORDED: unreadable");
    expect(text).toContain("pc-a (site-a) | W4 | 0.14.2+7654321");
    expect(text).not.toContain("Windows error 32");
  },
);

it("I12 failed commit date does not block either comparison", async () => {
  gitStub({ date: new Error("no commit date") });
  const lines = await report([fixture("one", record(stamp("0.14.1", "7654321", [])))]);
  expect(lines[0]).toContain("committed unavailable: no commit date");
  expect(lines.join("\n")).toContain("BEHIND");
  expect(lines).toContain("  -tool");
});

it("I12 real partial clone has only the needed table blob absent and makes zero remote calls", async () => {
  const origin = join(root, "origin.git");
  const seed = join(root, "seed");
  const clone = join(root, "clone");
  const log = join(root, "uploadpack.log");
  const runner = join(root, "uploadpack.sh");
  const { git: realGit } = await vi.importActual<typeof import("../../src/release/git.js")>("../../src/release/git.js");
  const setup = (cwd: string, ...args: string[]) => realGit(cwd, args).trim();
  mkdirSync(seed);
  setup(seed, "init", "-b", "integration");
  mkdirSync(join(seed, "src", "http"), { recursive: true });
  writeFileSync(join(seed, "package.json"), '{"version":"0.14.2"}');
  writeFileSync(join(seed, "src/http/allowlist.ts"), basicTable);
  setup(seed, "add", ".");
  setup(seed, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "Fixture");
  const blob = setup(seed, "rev-parse", "HEAD:src/http/allowlist.ts");
  setup(root, "clone", "--bare", seed, origin);
  setup(origin, "config", "uploadpack.allowFilter", "true");
  setup(root, "-c", "protocol.file.allow=always", "clone", "--filter=blob:none", "--no-checkout", pathToFileURL(origin).href, clone);
  expect(setup(clone, "-c", "protocol.file.allow=always", "show", "HEAD:package.json")).toBe('{"version":"0.14.2"}');
  const sh = (path: string) => `'${path.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`;
  writeFileSync(runner, `printf called >> ${sh(log)}\nexit 1\n`);
  setup(clone, "config", "remote.origin.uploadpack", `sh ${sh(runner)}`);
  expect(() => setup(clone, ...guards, "cat-file", "-e", blob)).toThrow();
  expect(setup(clone, ...guards, "show", "HEAD:package.json")).toBe('{"version":"0.14.2"}');
  const commit = setup(clone, "rev-parse", "HEAD");
  vi.mocked(git).mockImplementation((_dir, args) => realGit(clone, args));
  const lines = await report([fixture("one", record(stamp("0.14.1")))], "integration");
  expect(lines[0]).toContain(`0.14.2+${commit.slice(0, 8)}`);
  expect(lines[0]).toContain("table unavailable:");
  expect(lines.join("\n")).toContain("BEHIND");
  expect(lines).toContain("  tool diff unavailable: unreadable at ref");
  expect(existsSync(log)).toBe(false);
  expect(() => setup(clone, "-c", "protocol.file.allow=always", "cat-file", "-p", blob)).toThrow();
  expect(readFileSync(log, "utf8")).toBe("called");
});

it("I13 flags duplicate hosts case-insensitively and sanitizes every printed record and git string", async () => {
  const noisy = "A|\n\u0001\u001b\\" + "x".repeat(10_000);
  const dirty = {
    ...record({ ...stamp(), builtAt: noisy, tools: [[noisy, "read"]] }, "site-a", noisy),
    writtenAt: noisy, mcpJs: noisy,
  };
  gitStub({ date: new Error(noisy.replace("\n", "") + "\nnot printed") });
  const paths = [
    fixture("one", dirty), fixture("two", record(stamp("0.14.2", "other"), "SITE-A")),
    fixture("three", record(stamp(), "other-a")), fixture("four", record(stamp(), "OTHER-A")),
  ];
  const lines = await report(paths);
  expect(lines.filter(l => l.endsWith("duplicate host"))).toHaveLength(16);
  expect(lines[0]).toContain(`unavailable: A&#124;\\${"x".repeat(77)}`);
  expect(lines.join("")).not.toMatch(/[\x00-\x1f]|x{78}/);
  expect(lines.filter(l => l.includes(" | W1 | "))).toHaveLength(4);
  expect(lines.join("\n")).toContain("A&#124;");
});
