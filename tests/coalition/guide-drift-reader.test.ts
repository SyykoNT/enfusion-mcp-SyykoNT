import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { makeLayer } from "../../src/pak/stack.js";
import { PakVirtualFS } from "../../src/pak/vfs.js";
import { logger } from "../../src/utils/logger.js";
import * as drift from "./guide-drift.js";
import { FIXTURE_PIN, GAME_FILES, writeBadPak, writeGoodPak, writePak } from "./guide-drift-fixtures.js";

const { gameRegistration, gameVerdict, probeGame, readGameFacts, withPakWarningGuard } = drift;
let root: string;
let bad: string;
beforeAll(() => {
  root = fs.mkdtempSync(join(os.tmpdir(), "guide-drift-0x-"));
  console.log(`Reader fixtures: ${root}`);
  bad = writeBadPak(join(root, "o", "addons", "data", "bad.pak"));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const p = join("probe-fixture");
const addons = join(p, "addons");
const data = join(addons, "data");
const pak = join(data, "a.pak");
const healthy = { errors: [], paks: [pak] };
const indexed = { allFilePaths: () => [...GAME_FILES] };
const entry = (name: string, dir = false) => ({ name, isDirectory: () => dir, isFile: () => !dir });
function error(code: string): never {
  throw Object.assign(new Error(code), { code });
}
const disk = (code?: string) => ({
  statSync: () => ({ isDirectory: () => true }),
  readdirSync: (path: string) => path === addons ? code ? error(code) : [entry("data", true)] : [entry("a.pak")],
});
const incomplete = (path: string) => `game index incomplete (pak ${path}: parse failed)`;
const expectNoParserBytes = (output: string) => {
  const fixtureRoot = JSON.stringify(root).slice(1, -1);
  expect(output.replaceAll(fixtureRoot, "<fixture>")).not.toMatch(/SECRET|NOTAPAK|0x|4e4f5441|41544f4e|53454352|52434553/i);
};

it("(k, s) rejects empty and non-slotted indexes", () => {
  for (const [files, problem] of [
    [[], "no indexed files"],
    [["Prefabs/Weapons/Rifles/Rifle_01.et"], "no /Compositions/Slotted/ paths"],
  ] as const) {
    const facts = readGameFacts(p, vi.spyOn, disk(), () => ({ allFilePaths: () => [...files] }));
    expect(gameVerdict(healthy, facts, FIXTURE_PIN)).toEqual([`game index empty or unreadable (${problem})`]);
  }
});

it("(o, z) reports a lone malformed pak without printing parser bytes; skips an absent install", () => {
  const warn = logger.warn;
  const originalWarn = vi.spyOn(logger, "warn");
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
  const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const facts = readGameFacts(join(root, "o"), vi.spyOn);
  const lines = gameVerdict({ errors: [], paks: [bad] }, facts, FIXTURE_PIN);
  expect(facts).toEqual({ files: [], errors: [], warnings: [`pak ${bad}: parse failed`] });
  expect(lines).toEqual([incomplete(bad)]);
  expect(originalWarn).not.toHaveBeenCalled();
  expect(logger.warn).toBe(warn);
  const output = JSON.stringify([facts, lines, stderr.mock.calls, stdout.mock.calls, consoleWarn.mock.calls, originalWarn.mock.calls]);
  expect(output).toContain(JSON.stringify(`pak ${bad}: parse failed`).slice(1, -1));
  expectNoParserBytes(output);
  expect(readGameFacts(root, vi.spyOn)).toEqual({ skip: join(root, "addons") });
});

it("(r) distinguishes access errors from absence", () => {
  expect(probeGame(p, disk("EACCES"))).toEqual({ errors: [`${addons} EACCES`], paks: [] });
  expect(probeGame(p, disk("ENOENT"))).toEqual({ absent: addons });
});

it("sorts regular paks in scope and reports a nested read error without indexing", () => {
  const fake = {
    ...disk(),
    readdirSync: (path: string) => path === addons ? [entry("z.PAK"), entry("data", true), entry("notes.txt")]
      : [entry("deeper", true), entry("a.pak")],
  };
  expect(probeGame(p, fake)).toEqual({ errors: [], paks: [pak, join(addons, "z.PAK")].sort() });
  const denied = { ...fake, readdirSync: (path: string) => path === data ? error("EPERM") : fake.readdirSync(path) };
  const index = vi.fn(() => indexed);
  expect(readGameFacts(p, vi.spyOn, denied, index)).toEqual({ files: [], errors: [`${data} EPERM`], warnings: [] });
  expect(index).not.toHaveBeenCalled();
});

it("(t0) keeps the registration access error even if execution is healthy", () => {
  const registration = probeGame(p, disk("EACCES"));
  const facts = readGameFacts(p, vi.spyOn, disk(), () => indexed);
  expect(gameVerdict(registration, facts, FIXTURE_PIN)).toEqual([`game index empty or unreadable (at registration: ${addons} EACCES)`]);
});

it("(t0b) keeps a registration error and an execution parse warning in order", () => {
  const registration = probeGame(p, disk("EACCES"));
  const facts = readGameFacts(join(root, "o"), vi.spyOn);
  expect(gameVerdict(registration, facts, FIXTURE_PIN)).toEqual([
    `game index empty or unreadable (at registration: ${addons} EACCES)`, incomplete(bad),
  ]);
});

it("(t) disappearance after registration is a failure, not a skip", () => {
  const first = vi.fn(disk().readdirSync).mockImplementationOnce(() => [entry("data", true)]);
  const seq = { ...disk(), readdirSync: (path: string) => path === addons && first.mock.calls.length ? error("ENOENT") : first(path) };
  const registration = probeGame(p, seq);
  expect(registration).toEqual(healthy);
  const facts = readGameFacts(p, vi.spyOn, seq);
  expect(gameVerdict(registration, facts, FIXTURE_PIN)).toEqual(["game index empty or unreadable (addons present at registration, absent at run time)"]);
});

it("(v) readable empty folders never consult an existing index", () => {
  const fake = { ...disk(), readdirSync: (path: string) => path === addons ? [entry("data", true)] : [] };
  const index = vi.fn(() => indexed);
  const facts = readGameFacts(p, vi.spyOn, fake, index);
  const detail = `no .pak in VFS scope under ${addons}`;
  expect(facts).toEqual({ files: [], errors: [detail], warnings: [] });
  expect(index).not.toHaveBeenCalled();
  expect(gameVerdict(healthy, facts, FIXTURE_PIN)).toEqual([`game index empty or unreadable (${detail})`]);
});

it("(w) registration skips only absence and does not read an index or decide a verdict", () => {
  const read = vi.spyOn(drift, "readGameFacts");
  const verdict = vi.spyOn(drift, "gameVerdict");
  expect(gameRegistration(p, disk("ENOENT"))).toEqual({ skip: `game data: skipped, ${addons} is missing` });
  expect(gameRegistration(p, disk())).toEqual({ run: healthy });
  expect(gameRegistration(p, disk("EACCES"))).toEqual({ run: { errors: [`${addons} EACCES`], paks: [] } });
  expect(read).not.toHaveBeenCalled();
  expect(verdict).not.toHaveBeenCalled();
});

it("(x) reads the same pak path fresh each time, without consulting the game singleton", () => {
  const path = join(root, "x");
  const a = writeGoodPak(join(path, "addons", "data", "a.pak"), GAME_FILES);
  const registration = probeGame(path);
  const get = vi.spyOn(PakVirtualFS, "get");
  const forPaks = vi.spyOn(PakVirtualFS, "forPaks");
  const good = readGameFacts(path, vi.spyOn);
  expect(good).toEqual({ files: GAME_FILES, errors: [], warnings: [] });
  expect(gameVerdict(registration, good, FIXTURE_PIN)).toEqual([]);
  writeBadPak(a);
  expect(gameVerdict(registration, readGameFacts(path, vi.spyOn), FIXTURE_PIN)).toEqual([incomplete(a)]);
  expect(get).not.toHaveBeenCalled();
  expect(forPaks.mock.calls).toEqual([[[a]], [[a]]]);
});

it("(y) reports execution access errors before looking at the pak count", () => {
  const index = vi.fn(() => indexed);
  const facts = readGameFacts(p, vi.spyOn, disk("EACCES"), index);
  expect(facts).toEqual({ files: [], errors: [`${addons} EACCES`], warnings: [] });
  expect(index).not.toHaveBeenCalled();
  expect(gameVerdict(healthy, facts, FIXTURE_PIN)).toEqual([`game index empty or unreadable (${addons} EACCES)`]);
});

it("(m2) warns on the bad pak and reports no guide verdict from the partial index", () => {
  const path = join(root, "m");
  writeGoodPak(join(path, "addons", "data", "a.pak"), GAME_FILES);
  const b = writeBadPak(join(path, "addons", "data", "b.pak"));
  const facts = readGameFacts(path, vi.spyOn);
  expect(facts).toEqual({ files: GAME_FILES, errors: [], warnings: [`pak ${b}: parse failed`] });
  expect(gameVerdict(probeGame(path), facts, FIXTURE_PIN)).toEqual([incomplete(b)]);
});

it("(ws) sanitizes a warning from a shipped Workshop layer", () => {
  const dir = join(root, "w", "Synthetic_0000000000000000");
  const b = writeBadPak(join(dir, "data.pak"));
  const originalWarn = vi.spyOn(logger, "warn");
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  const { warnings } = withPakWarningGuard(vi.spyOn, () =>
    makeLayer({ id: "Synthetic", guid: "0000000000000000", title: "Synthetic", source: "workshop", dir }, 0).list("Prefabs"));
  expect(warnings).toEqual([`pak ${b}: parse failed`]);
  expect(originalWarn).not.toHaveBeenCalled();
  expectNoParserBytes(JSON.stringify([warnings, stderr.mock.calls]));
  console.log(warnings[0]);
});

it("(dbg) drops parser debug output and restores both logger methods", () => {
  vi.stubEnv("ENFUSION_MCP_DEBUG", "1");
  const path = join(root, "d");
  const b = writePak(join(path, "addons", "data", "dbg.pak"), Buffer.from("FORM\0\0\0\x0cPAC1ZQXJ\0\0\0\0", "ascii"));
  const { warn, debug } = logger;
  vi.spyOn(logger, "info").mockImplementation(() => {});
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  const facts = readGameFacts(path, vi.spyOn);
  const lines = gameVerdict(probeGame(path), facts, FIXTURE_PIN);
  expect(lines).toEqual([incomplete(b)]);
  expect(stderr).not.toHaveBeenCalled();
  expect(JSON.stringify([facts, lines])).not.toMatch(/ZQXJ|unknown chunk|5a51584a|4a58515a/i);
  expect(logger.warn).toBe(warn);
  expect(logger.debug).toBe(debug);
});

it("withholds other warnings and restores both methods when a read throws", () => {
  const { warn, debug } = logger;
  expect(withPakWarningGuard(vi.spyOn, () => logger.warn("synthetic warning")).warnings).toEqual(["pak index warning (text withheld)"]);
  expect(() => withPakWarningGuard(vi.spyOn, () => { throw new Error("synthetic read error"); })).toThrow("synthetic read error");
  expect(logger.warn).toBe(warn);
  expect(logger.debug).toBe(debug);
});
