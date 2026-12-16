import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, renameSync, symlinkSync, writeFileSync, type Dirent, type PathLike } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { rmSync } from "../helpers/rm-tree.js";

vi.mock("node:fs/promises", async (load) => {
  const fs = await load<typeof import("node:fs/promises")>();
  return { ...fs, lstat: vi.fn(fs.lstat), open: vi.fn(fs.open), readdir: vi.fn(fs.readdir) };
});
import { lstat, open, readdir } from "node:fs/promises";
import { workshopLookup } from "../../src/tools/workshop-lookup.js";

const list = vi.mocked<(path: PathLike, options: { withFileTypes: true }) => Promise<Dirent[]>>(readdir);
const A = "AAAAAAAAAAAAAAAA", B = "BBBBBBBBBBBBBBBB", C = "CCCCCCCCCCCCCCCC", D = "DDDDDDDDDDDDDDDD";
const MiB = 1024 * 1024;
let tmp: string, workshop: string, loose: string, packed: string;
const gproj = (guid: string) => `GameProject {\n GUID "${guid}"\n TITLE "Project ${guid}"\n}\n`;
const dep = (assetId: string, version: string) => ({ assetId, assetName: `Dependency ${assetId}`, version });
const sd = (id = A, version = "1.0", dependencies?: ReturnType<typeof dep>[]) =>
  JSON.stringify({ id, name: `Mod ${id}`, revision: { version, dependencies } });
const config = () => ({ workshopPath: workshop, addonsDir: loose, packedPath: packed });
const scan = async (guid = A, cfg = config()) => (await workshopLookup(cfg, guid)).content[0].text;
function make(root: string, folder: string, files: Record<string, string | Buffer> = {}) {
  const dir = join(root, folder);
  mkdirSync(dir, { recursive: true });
  for (const [name, data] of Object.entries(files)) writeFileSync(join(dir, name), data);
  return dir;
}
function link(target: string, dest: string) {
  symlinkSync(target, dest, process.platform === "win32" ? "junction" : "dir");
}

beforeEach(() => {
  vi.clearAllMocks();
  tmp = mkdtempSync(join(tmpdir(), "emcp-workshop-lookup-"));
  workshop = make(tmp, "workshop");
  loose = make(tmp, "loose");
  packed = make(tmp, "packed");
});
afterEach(() => {
  vi.mocked(lstat).mockReset();
  vi.mocked(open).mockReset();
  list.mockReset();
  rmSync(tmp, { recursive: true, force: true });
});

it.each([undefined, null, "", 1, {}, "/", `${A}\n`, "Ａ".repeat(16), "G".repeat(16)])(
  "rejects invalid GUID %j before filesystem access",
  async (guid) => {
    expect(await workshopLookup(config(), guid)).toMatchObject({ isError: true });
    for (const fn of [lstat, open, readdir]) expect(fn).not.toHaveBeenCalled();
  },
);

it("reports a complete offline miss only in the configured roots; ignores other roots", async () => {
  const fake = make(tmp, "server-downloads/addons/not-scanned", { "addon.gproj": gproj(A) });
  const more = make(tmp, "more");
  const text = await scan(A.toLowerCase(), { ...config(), addonsDir: ` ${loose}, ${more} `, workshopPath: "" });
  expect(text).toContain(`Offline: local copies only; Workshop latest not checked.\nGUID: ${A}`);
  expect(text).toContain("Loaded by a process: not checked.");
  expect(text).toContain(`loose addons ${JSON.stringify(more)}`);
  expect(text).not.toContain(JSON.stringify(workshop));
  expect(text).not.toContain(JSON.stringify(fake));
  expect(text).toMatch(/Not installed in the named roots; no local metadata for this GUID\.\nSearch verdict: complete\.$/);
});

it("uses content in every root, includes non-addon.gproj and metadata-free copies, and has no child cap", async () => {
  for (let i = 0; i < 520; i++) make(workshop, `first-${i}`);
  const dirs = [
    make(workshop, "z-no-suffix", { "ServerData.json": "\uFEFF" + sd() }),
    make(loose, "dev", { "different.gproj": "\uFEFF" + gproj(A) }),
    make(packed, "bundle", { "packed.gproj": gproj(A) }),
    make(workshop, "z-project-only", { "other.gproj": gproj(A) }),
  ];
  const text = await scan(A.toLowerCase());
  for (const dir of dirs) expect(text).toContain(JSON.stringify(dir));
  expect(text.match(/^Present in root:/gm)).toHaveLength(4);
  expect(text).toContain("Identity from .gproj only; ServerData.json missing.");
  expect(text).toContain("Cached info as of: unknown (meta absent).");
  expect(text).toMatch(/Search verdict: complete\.$/);
});

it("names missing, non-directory and unreadable roots, without giving a clean miss", async () => {
  const missing = join(tmp, "missing"), file = join(tmp, "file");
  writeFileSync(file, "");
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  list.mockImplementation((p, opts) => p === packed
    ? Promise.reject(Object.assign(new Error(), { code: "EACCES" }))
    : fs.readdir(p, opts));
  const text = await scan(A, { workshopPath: missing, addonsDir: file, packedPath: packed });
  expect(text).toContain(`${JSON.stringify(missing)}: missing or ambiguous directory entry`);
  expect(text).toContain(`${JSON.stringify(file)}: not a directory`);
  expect(text).toContain(`${JSON.stringify(packed)}: EACCES`);
  expect(text).toContain("Not found in the parts read.");
  expect(text).toMatch(/Search verdict: incomplete\.$/);
});

it("reports a linked root, ancestor, child and metadata leaf without opening targets", async () => {
  const outside = make(tmp, "outside");
  const externalMod = make(outside, "mod", { "ServerData.json": sd() });
  const rootLink = join(tmp, "root-link"), childLink = join(packed, "child-link");
  link(outside, rootLink);
  link(externalMod, childLink);
  const leaf = join(make(workshop, "leaf", { "safe.gproj": gproj(A) }), "ServerData.json");
  link(externalMod, leaf);
  const text = await scan(A, { ...config(), addonsDir: `${rootLink},${join(rootLink, "mod")}` });
  for (const p of [rootLink, childLink, leaf]) expect(text).toContain(JSON.stringify(p));
  expect(text).toContain("link or reparse point, not read");
  expect(text).toMatch(/Search verdict: incomplete\.$/);
  expect(vi.mocked(readdir).mock.calls.map(([p]) => p)).not.toContain(rootLink);
  expect(vi.mocked(readdir).mock.calls.map(([p]) => p)).not.toContain(childLink);
  expect(vi.mocked(open).mock.calls.map(([p]) => p)).not.toContain(leaf);
  expect(vi.mocked(open).mock.calls.map(([p]) => p)).not.toContain(join(externalMod, "ServerData.json"));
});

it("trusts the Windows reparse flag in a directory listing even if lstat would see a regular file", async () => {
  const mod = make(workshop, "mod", { "ServerData.json": sd() });
  const file = join(mod, "ServerData.json");
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  list.mockImplementation(async (p, opts) => {
    const items = await fs.readdir(p, opts);
    if (p === mod) for (const entry of items) entry.isSymbolicLink = () => true;
    return items;
  });
  const text = await scan();
  expect(text).toContain(`${JSON.stringify(file)}: present, metadata not read: link or reparse point, not read`);
  expect(text).toMatch(/Search verdict: incomplete\.$/);
  expect(vi.mocked(lstat).mock.calls.map(([p]) => p)).not.toContain(file);
  expect(open).not.toHaveBeenCalled();
});

it("does not count suffix or conflicting identities as matches", async () => {
  const dirs = [
    make(workshop, `looks-like_${A}`, { "ServerData.json": sd(B) }),
    make(workshop, "different", { "ServerData.json": sd(A), "other.gproj": gproj(B) }),
    make(loose, "conflicting-projects", { "one.gproj": gproj(A), "two.gproj": gproj(B) }),
  ];
  const text = await scan();
  for (const dir of dirs) expect(text).toContain(`${JSON.stringify(dir)}: conflicting metadata`);
  expect(text).not.toContain("Present in root:");
  expect(text).toContain("Not found in the parts read.");
});

it("reports malformed, wrong-shape and oversized files at every input boundary", async () => {
  const dirs = [
    make(workshop, "large", { "ServerData.json": Buffer.alloc(MiB + 1) }),
    make(workshop, "short", { "ServerData.json": '{"id":' }),
    make(workshop, "invalid-dep", { "ServerData.json": sd(A, "1", [dep(B, "")]) }),
    make(workshop, "invalid-utf8", { "ServerData.json": Buffer.from([0xc0, 0xaf]) }),
    make(loose, "big-project", { "other.gproj": Buffer.alloc(MiB / 4 + 1) }),
    make(loose, "double-bom", { "addon.gproj": "\uFEFF\uFEFF" + gproj(A) }),
    make(loose, "bad-project", { "addon.gproj": gproj(A).slice(0, -3) }),
    make(packed, "big-meta", { "ServerData.json": sd(), meta: Buffer.alloc(8 * MiB + 1) }),
    make(packed, "bad-meta", { "ServerData.json": sd(), meta: '{"meta":{"versions":{}}}' }),
    make(workshop, "big-manifest", { "ServerData.json": sd(), "data_1.0_manifest.json": Buffer.alloc(MiB + 1) }),
    make(workshop, "unsafe-size", { "ServerData.json": sd(), "data_1.0_manifest.json": '{"size":9007199254740992}' }),
    make(workshop, "bad-manifest", { "ServerData.json": sd(), "data_1.0_manifest.json": "[]" }),
  ];
  const text = await scan();
  for (const dir of dirs) expect(text).toMatch(new RegExp(`${basename(dir)}[^\\n]*present, metadata not read`));
  expect(text).toMatch(/Search verdict: incomplete\.$/);
  expect(vi.mocked(open).mock.calls.map(([p]) => p)).not.toContain(join(dirs[0], "ServerData.json"));
});

it("rejects replacement between lstat and open without reading the opened replacement", async () => {
  const dir = make(workshop, "changed", { "ServerData.json": sd(), replacement: sd(B) });
  const file = join(dir, "ServerData.json");
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const read = vi.fn();
  vi.mocked(open).mockImplementation(async (p, flags, mode) => {
    if (p !== file) return fs.open(p, flags, mode);
    renameSync(file, join(dir, "original"));
    renameSync(join(dir, "replacement"), file);
    const opened = await fs.open(p, flags, mode);
    return Object.assign(opened, { read });
  });
  const text = await scan();
  expect(text).toContain(`${JSON.stringify(file)}: present, metadata not read: changed while read`);
  expect(text).toMatch(/Search verdict: incomplete\.$/);
  expect(read).not.toHaveBeenCalled();
});

it("sums only installed manifests; reports missing, excessive, linked and unsafe totals as unknown", async () => {
  const good = make(workshop, "good", {
    "ServerData.json": sd(),
    meta: '\uFEFF{"meta":{"updatedAt":"2026-12-02T14:00:00Z"}}',
    "data_1.0_manifest.json": '\uFEFF{"size":100}',
    "other_1.0_manifest.json": '{"size":23}',
    "data_0.9_manifest.json": "not even JSON",
  });
  const missing = make(workshop, "missing", { "ServerData.json": sd(A, "0.1") });
  const many = make(workshop, "many", { "ServerData.json": sd(), ...Object.fromEntries(
    Array.from({ length: 65 }, (_, i) => [`${i}_1.0_manifest.json`, '{"size":1}']),
  ) });
  const linked = make(workshop, "linked", { "ServerData.json": sd(), "data_1.0_manifest.json": '{"size":1}' });
  link(good, join(linked, "other_1.0_manifest.json"));
  const unsafe = make(workshop, "unsafe", { "ServerData.json": sd(), "a_1.0_manifest.json": '{"size":9007199254740991}', "b_1.0_manifest.json": '{"size":1}' });
  const text = await scan();
  expect(text).toContain(`Present in root: Workshop ${JSON.stringify(good)}, "Mod ${A}", version "1.0"\n  Size (installed revision manifests): 123 bytes.`);
  expect(text).toContain('Cached info as of: "2026-12-02T14:00:00Z".');
  for (const dir of [missing, many, linked, unsafe]) {
    expect(text).toContain(`Present in root: Workshop ${JSON.stringify(dir)}, "Mod ${A}", version "${dir === missing ? "0.1" : "1.0"}"\n  Size (installed revision manifests): unknown.`);
  }
  expect(text).not.toContain("data_0.9_manifest.json");
  expect(text).toContain("exceeds 64 installed revision manifests");
  expect(text).toContain("installed revision manifest total exceeds the safe integer range");
  expect(text).toMatch(/Search verdict: incomplete\.$/);
  expect(vi.mocked(open).mock.calls.map(([p]) => p)).not.toContain(join(many, "0_1.0_manifest.json"));
});

it("compares all installed copies of a dependency and calls a dependency missing only on a complete scan", async () => {
  make(workshop, "target", {
    "ServerData.json": sd(A, "3", [dep(B, "1.10"), dep(C, "1.0.0"), dep(D, "1")]),
  });
  make(workshop, "older", { "ServerData.json": sd(B, "1.2") });
  make(loose, "newer", { "ServerData.json": sd(B, "1.11") });
  make(packed, "non-numeric", { "ServerData.json": sd(B, "v1.10") });
  make(packed, "equivalent", { "ServerData.json": sd(C, "1.0") });
  const text = await scan();
  expect(text).toContain(`- ${B} "Dependency ${B}", required version "1.10"`);
  expect(text).toContain(`"Mod ${B}", version "1.2": older.`);
  expect(text).toContain(`"Mod ${B}", version "1.11": newer.`);
  expect(text).toContain(`"Mod ${B}", version "v1.10": unknown order.`);
  expect(text).toContain(`"Mod ${C}", version "1.0": equal.`);
  expect(text).toContain("Missing in the named roots.");
  expect(text).toMatch(/Search verdict: complete\.$/);
  const incomplete = await scan(A, { ...config(), addonsDir: `${loose},${join(tmp, "not-there")}` });
  expect(incomplete).not.toMatch(/older\.|newer\.|equal\.|Missing in the named roots/);
  expect(incomplete).toContain("unknown order (incomplete scan).");
  expect(incomplete).toContain("Not found in the parts read.");
});

it("uses Windows meta dependencies only from the installed revision when ServerData has no list", async () => {
  make(workshop, "target", {
    "ServerData.json": sd(A),
    meta: JSON.stringify({ meta: { versions: [
      { version: "2.0", dependencies: [dep(D, "5")] },
      { version: "1.0", dependencies: [dep(B.toLowerCase(), "900719925474099100")] },
    ] } }),
  });
  make(packed, "dependency", { "ServerData.json": sd(B, "900719925474099101") });
  const text = await scan();
  expect(text).toContain("Dependencies (installed version in meta):");
  expect(text).toContain(`- ${B} "Dependency ${B.toLowerCase()}", required version "900719925474099100"`);
  expect(text).toContain('version "900719925474099101": newer.');
  expect(text).not.toContain(D);
});
