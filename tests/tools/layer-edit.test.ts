import { createHash } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadConfig, type Config } from "../../src/config.js";
import { runLayerEdit } from "../../src/tools/layer-edit.js";
import { rmSync } from "../helpers/rm-tree.js";

const mock = vi.hoisted(() => ({
  processes: vi.fn<() => { pid: number; cmd: string }[]>(() => []),
  rename: vi.fn(),
  writeTemp: vi.fn(),
  readFd: vi.fn<(bytes: Buffer) => Buffer | undefined>(),
}));
vi.mock("../../src/utils/workbench-proc.js", async original => ({
  ...await original<typeof import("../../src/utils/workbench-proc.js")>(), readImageRowsSync: mock.processes,
}));
vi.mock("node:fs", async original => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    renameSync: (from: string, to: string) => { mock.rename(from, to); actual.renameSync(from, to); },
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      if (typeof args[0] === "number") mock.writeTemp();
      actual.writeFileSync(...args);
    },
    readFileSync: (path: string | number, options?: never) => {
      if (typeof path !== "number" || options) return actual.readFileSync(path, options);
      const bytes = actual.readFileSync(path);
      return mock.readFd(bytes) ?? bytes;
    },
  };
});

const A = "a.layer", B = "b.LAYER";
const simple = "Prop Oak {\n coords 0 2.000 1\n angles 00.0 012.00 -0.000\n}\n";
let root: string, projectPath: string, config: Config;
const args = (part: Partial<Parameters<typeof runLayerEdit>[1]> = {}) =>
  ({ projectPath, files: [A], action: "set" as const, name: "Oak", property: "coords", value: "0 2 3", apply: false, ...part });
const call = (part?: Parameters<typeof args>[0]) => runLayerEdit(config, args(part));
const put = (file: string, text: string) => writeFileSync(join(projectPath, file), text);
const read = (file = A) => readFileSync(join(projectPath, file));
const crlf = (s: string) => s.replaceAll("\n", "\r\n");
const snapshot = () => Object.fromEntries(readdirSync(projectPath, { withFileTypes: true }).filter(e => e.isFile())
  .map(e => [e.name, {
    bytes: read(e.name), sha256: createHash("sha256").update(read(e.name)).digest("hex"),
    mtime: statSync(join(projectPath, e.name)).mtimeMs,
  }]));
const body = (reply: ReturnType<typeof call>) => {
  expect(reply.isError, reply.content[0].text).toBe(false);
  return JSON.parse(reply.content[0].text);
};
const hashes = (part?: Parameters<typeof args>[0]): Record<string, string> =>
  Object.fromEntries(body(call(part)).files.map((f: { file: string; sha256: string }) => [f.file, f.sha256]));
const refuse = (part: Parameters<typeof args>[0], why: RegExp) => {
  const before = snapshot();
  const entries = readdirSync(projectPath);
  const r = call(part);
  expect(r.isError).toBe(true);
  expect(r.content[0].text).toMatch(why);
  expect(r.content[0].text).toContain("Nothing was written");
  expect(snapshot()).toEqual(before);
  expect(readdirSync(projectPath)).toEqual(entries);
};
function rotate(yaw: number, part: Parameters<typeof args>[0] = {}) {
  return { action: "rotate" as const, names: ["Oak"], about: "0 0", yaw, ...part };
}
function apply(part?: Parameters<typeof args>[0]) {
  const expectedSha256 = hashes(part);
  return body(call({ ...part, apply: true, expectedSha256 }));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "layer-edit-"));
  const projects = join(root, "projects");
  projectPath = join(projects, "sample");
  mkdirSync(projectPath, { recursive: true });
  put("sample.gproj", 'GameProject {\n ID "Example"\n GUID "0123456789ABCDEF"\n}\n');
  put(A, simple);
  config = { ...loadConfig(), projectPath: projects, gamePath: join(root, "game"), workbenchPath: join(root, "tools"), workshopPath: join(root, "cache"), protectedAddons: [], profile: undefined };
  mock.processes.mockReset().mockReturnValue([]);
  mock.rename.mockReset();
  mock.writeTemp.mockReset();
  mock.readFd.mockReset();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it.each([
  ["LF", simple],
  ["CRLF", crlf(simple)],
  ["mixed", simple.replace("coords 0 2.000 1\n", "coords 0 2.000 1\r\n")],
  ["BOM", "\uFEFF" + crlf(simple)],
  ["no final newline", crlf(simple).slice(0, -2)],
])("round trips and previews without writing: %s", (_, source) => {
  put(A, source);
  const before = snapshot();
  const same = { value: "0 2.000 1" };
  for (const part of [same, rotate(360)]) {
    expect(body(call(part)).files[0]).toMatchObject({ diff: "", changedLines: 0, sha256: before[A].sha256 });
    apply(part);
    expect(snapshot()).toEqual(before);
  }
  expect(body(call()).files[0]).toMatchObject({ changedLines: 1, diff: expect.stringContaining("+ coords 0 2 3") });
  expect(snapshot()).toEqual(before);
  apply();
  expect(read()).toEqual(Buffer.from(source.replace("coords 0 2.000 1", "coords 0 2 3")));
});

it("reads top-level, grouped, nested and unnamed entities without listing components", () => {
  put(A, '\uFEFF// layer header\r\nProp Oak : "{A001010101010101}Prefabs/Oak.et" {\n coords 0  0\t2\n scale 2\n Component Data "{ABCD010101010101}" {\n  coords 7 8 9\n }\n {\n  Prop Acorn {\n   angleX 12\n   angleZ 3\n  }\n }\n}\n$grp Stone : "{A002020202020202}Prefabs/Stone.et" {\n Pebble {\n  angleY 42\n }\n}\nProp { }\n');
  const { entities, total, truncated } = body(call({ action: "read", projectPath: undefined, modName: "sample" }));
  expect(total).toBe(4);
  expect(truncated).toBe(false);
  expect(entities).toEqual([
    { file: A, class: "Prop", name: "Oak", line: 2, prefab: "{A001010101010101}Prefabs/Oak.et", coords: "0  0\t2", scale: "2", angleForm: "none", pitch: 0, yaw: 0, roll: 0 },
    { file: A, class: "Prop", name: "Acorn", line: 9, parent: "Oak", angleForm: "single-axis", pitch: 12, yaw: 0, roll: 3 },
    { file: A, class: "Stone", name: "Pebble", line: 16, prefab: "{A002020202020202}Prefabs/Stone.et", group: { class: "Stone", prefab: "{A002020202020202}Prefabs/Stone.et" }, angleForm: "single-axis", pitch: 0, yaw: 42, roll: 0 },
    { file: A, class: "Prop", line: 20, angleForm: "none", pitch: 0, yaw: 0, roll: 0 },
  ]);
  expect(body(call({ action: "read", names: ["Pebble"] })).entities.map((e: { name: string }) => e.name)).toEqual(["Pebble"]);
  refuse(rotate(90, { names: ["Acorn"] }), /Acorn.*nested inside Oak.*local/);
  refuse(rotate(90, { about: "Acorn" }), /Acorn.*nested inside Oak.*local/);
  refuse({ name: "Acorn" }, /nested inside Oak/);
  refuse({ name: "Prop" }, /No entity named Prop/);
  const before = read().toString();
  apply(rotate(90));
  expect(read()).toEqual(Buffer.from(before.replace("0  0\t2", "2  0\t0").replace(" coords 2  0\t0\n", " coords 2  0\t0\n angleY 90\n")));
});

it("lists every entity and its total, leaving pages to the shared reply budget", () => {
  put(A, Array.from({ length: 700 }, (_, i) => `Prop Unit_${i} { }\n`).join(""));
  const r = call({ action: "read" });
  expect(body(r)).toMatchObject({ total: 700, truncated: false });
  expect(body(r).entities).toHaveLength(700);
});

it("resolves angle forms and refuses mixed or nonlevel rotate targets", () => {
  const extra = "Prop Fir {\n coords 0 0 0\n angleX 0\n angleZ 0.0\n}\nProp Birch {\n angles 0 20 0\n angleY 35\n}\nProp Ash {\n coords 0 0 0\n angles 1 0 0\n}\nProp Elm {\n coords 0 0 0\n angleZ -2\n}\n";
  put(A, simple + extra);
  const { entities } = body(call({ action: "read" }));
  expect(entities).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: "Oak", angleForm: "angles", yaw: 12 }),
    expect.objectContaining({ name: "Birch", angleForm: "both", ambiguous: true, rawTransforms: [{ line: 11, text: " angles 0 20 0" }, { line: 12, text: " angleY 35" }] }),
  ]));
  expect(entities.find((e: { name: string }) => e.name === "Birch")).not.toHaveProperty("yaw");
  refuse(rotate(90, { names: ["Birch"] }), /Birch.*both.*a\.layer:11.*a\.layer:12/);
  for (const target of ["Ash", "Elm"]) refuse(rotate(90, { names: [target] }), new RegExp(`${target}.*nonzero pitch or roll`));
  apply(rotate(90, { names: ["Fir"] }));
  expect(read()).toEqual(Buffer.from(simple + extra.replace(" coords 0 0 0\n", " coords 0 0 0\n angleY 90\n")));
});

it("inserts yaw after coords and retains the mixed ending of the anchor", () => {
  const source = "Prop Oak {\n  coords 0 0 1\r\n  angleX 0\n  scale 2\n}";
  put(A, source);
  apply(rotate(90));
  expect(read()).toEqual(Buffer.from(source.replace("coords 0 0 1\r\n", "coords 1 0 0\r\n  angleY 90\r\n")));
});

it("rotates in Bohemia FromYaw direction at plus and minus 90 degrees", () => {
  for (const [yaw, point, angle] of [[90, "1 2.000 0", "102.00"], [-90, "-1 2.000 0", "-78.00"]] as const) {
    put(A, simple);
    apply(rotate(yaw));
    expect(read()).toEqual(Buffer.from(simple.replace("0 2.000 1", point).replace("012.00", angle)));
  }
  refuse(rotate(0), /finite and non-zero/);
  refuse(rotate(Infinity), /finite and non-zero/);
});

it("preserves unchanged number spelling and rounds changed components", () => {
  put(A, "Prop Oak {\n coords 0005\t+002.000  1.234\n angleY -000.00\n}\n");
  apply(rotate(180, { about: "5 0.6168" }));
  expect(read()).toEqual(Buffer.from("Prop Oak {\n coords 0005\t+002.000  0.000\n angleY 180.00\n}\n"));
});

it("refuses missing and ambiguous names with locations", () => {
  put(B, "\n" + simple);
  refuse({ name: "Oka" }, /No entity named Oka.*Nearest names: Oak/);
  refuse({ files: [A, B] }, /Ambiguous entity Oak: a\.layer:1, b\.LAYER:2/);
});

it("sets, adds and removes properties, refusing invalid or missing properties", () => {
  refuse({ property: "color" }, /No property color.*Use add/);
  refuse({ action: "add" }, /already exists.*Use set/);
  refuse({ action: "remove", property: "color" }, /No property color/);
  refuse({ value: "1 color Red" }, /exactly one Enfusion property value/);
  refuse({ value: "1 angleY 90" }, /exactly one Enfusion property value/);
  refuse({ value: "1\n angleY 90" }, /single line/);
  refuse({ value: "{ 90 }" }, /exactly one Enfusion property value/);
  refuse({ property: "coords extra" }, /one identifier/);
  refuse({ property: "" }, /one identifier/);
  apply({ action: "add", property: "color", value: '"Crimson Red"' });
  const withColor = simple.replace("{\n", '{\n color "Crimson Red"\n');
  expect(read()).toEqual(Buffer.from(withColor));
  apply({ property: "color", value: "Crimson" });
  expect(read()).toEqual(Buffer.from(withColor.replace('"Crimson Red"', "Crimson")));
  apply({ action: "remove", property: "color" });
  expect(read()).toEqual(Buffer.from(simple));
});

it("appends exactly one unique element and keeps trailing newline convention", () => {
  const add = { action: "add" as const, name: undefined, property: undefined, value: undefined, file: A };
  refuse({ ...add, text: "Prop Fir {} Prop Ash {}" }, /exactly one top-level/);
  refuse({ ...add, text: "Prop Fir {" }, /line 1/);
  refuse({ ...add, text: "Prop Oak {}" }, /Oak already exists/);
  for (const final of ["", "\r\n"]) {
    put(A, crlf(simple.trimEnd()) + final);
    apply({ ...add, text: "Prop Fir {\n angleY 10\n}\n" });
    expect(read()).toEqual(Buffer.from(crlf(`${simple}Prop Fir {\n angleY 10\n}`) + final));
  }
  for (const text of ["Prop Fir {}", "Prop Fir {\r\n angleY 10\r\n}\r\n"]) {
    put(A, "");
    apply({ ...add, text });
    expect(read()).toEqual(Buffer.from(text));
  }
});

it("appends a group member after the last member and rejects new name clashes", () => {
  const group = "$grp Prop {\n Seed {}\r\n\tSprout {}\r\n}\n";
  put(A, simple + group);
  const part = { action: "add" as const, name: undefined, property: undefined, value: undefined };
  apply({ ...part, into: "Seed", text: "Sapling {\n angleY 10\n}" });
  expect(read()).toEqual(Buffer.from(simple + group.replace("\tSprout {}\r\n", "\tSprout {}\r\n\tSapling {\r\n\t angleY 10\r\n\t}\r\n")));
  refuse({ ...part, into: "Seed", text: "Oak {}" }, /Oak already exists/);
  refuse({ ...part, into: "Oak", text: "New {}" }, /not an addressable group member/);
  refuse({ ...part, into: "Seed", text: "New {} Second {}" }, /exactly one named group member/);
  refuse({ ...part, file: A, text: "$grp Prop {\n Oak {}\n}" }, /Oak already exists/);
  refuse({ ...part, file: A, text: "$grp Prop {\n New {}\n New {}\n}" }, /New already exists/);
});

it.each([
  ["inline siblings", " coords 0 0 1 scale 2\n", "coords", /alone on one line/],
  ["continued string", ' label "braces }"\\\n "second { line"\n', "label", /alone on one line/],
  ["quoted braces", ' label "{inside}"\n', "label", /quoted braces/],
  ["duplicate key", " scale 2\n scale 3\n", "scale", /a\.layer:3, a\.layer:4: duplicate scale/],
])("protects source span neighbours: %s", (_, neighbour, property, pattern) => {
  const source = "\uFEFF" + crlf(`// Layer \u03B1 \u{1F333}\nProp Oak {\n${neighbour} angleY 22  \n}\nProp Fir {} Prop Elm {}\n`);
  put(A, source);
  refuse({ property }, pattern);
  refuse({ action: "remove", property }, pattern);
  apply({ property: "angleY", value: "45" });
  const expected = source.replace("angleY 22", "angleY 45");
  expect(read()).toEqual(Buffer.from(expected));
  apply({ action: "remove", name: "Fir", property: undefined });
  expect(read()).toEqual(Buffer.from(expected.replace("Prop Fir {}", "")));
});

it("validates target and pivot coords and reports ambiguous transforms without resolving angles", () => {
  for (const [transform, error] of [
    ["", /Bad has no coords/],
    [" coords 1 2\n", /invalid coords on Bad/],
    [" coords 1 2 3\n coords 4 5 6\n", /Bad has duplicate coords/],
    [" coords 1 2 3\n angleY 3\n angleY 4\n", /Bad has duplicate angleY/],
    [" coords 1e0 2 3\n", /invalid coords on Bad/],
    [" coords 1 2 3\n angleY 1e0\n", /invalid angleY on Bad/],
    [" coords 1 2 3\n angles 0 3 0\n angleX 0\n", /Bad has both angle forms/],
  ] as const) {
    put(A, simple + `Prop Bad {\n${transform}}\n`);
    refuse(rotate(90, { names: ["Bad"] }), error);
    refuse(rotate(90, { about: "Bad" }), error);
    if (/duplicate|both/.test(error.source)) {
      const item = body(call({ action: "read", names: ["Bad"] })).entities[0];
      expect(item).toMatchObject({
        ambiguous: true,
        rawTransforms: transform.trimEnd().split("\n").map((line, i) => ({ line: simple.split("\n").length + 1 + i, text: line })),
      });
      expect(item).not.toHaveProperty("yaw");
    }
  }
  refuse(rotate(90, { names: ["Oak", "Oak"] }), /Duplicate rotate names/);
  for (const about of ["0 1 2", "0 Infinity", "0 1e0"]) refuse(rotate(90, { about }), /two finite decimal numbers/);
});

it("keeps missing yaw and out-of-range yaw byte-identical for 360 and 720", () => {
  put(A, "Prop Oak {\r\n coords 0 0 1\r\n}\r\nProp Fir {\r\n coords 0 0 1\r\n angleY 190\r\n}");
  const before = snapshot();
  for (const yaw of [360, 720]) {
    const part = rotate(yaw, { names: ["Oak", "Fir"] });
    expect(body(call(part)).files[0]).toMatchObject({ diff: "", changedLines: 0 });
    expect(apply(part).files[0].status).toBe("unchanged");
    expect(snapshot()).toEqual(before);
  }
  expect(mock.rename).not.toHaveBeenCalled();
});

it("keeps decimals at original precision and rounds signed ties away from zero", () => {
  put(A, "Prop Oak {\n coords 1 -2.00 0.0001\n angleY 0.0000\n}\n");
  apply(rotate(180, { about: "0.625 0.000025" }));
  expect(read()).toEqual(Buffer.from("Prop Oak {\n coords 0.25 -2.00 -0.0001\n angleY 180.0000\n}\n"));
  put(A, "Prop Oak {\n coords 1 0 0.0000\n angleY 0.0000\n}\n");
  apply(rotate(180, { about: "1 -0.00002" }));
  expect(read()).toEqual(Buffer.from("Prop Oak {\n coords 1 0 0.0000\n angleY 180.0000\n}\n"));
  put(A, "Prop Oak {\n coords 1 0 0.0000\n angleY 0.0000\n}\n");
  apply(rotate(0.00005, { about: "Oak" }));
  expect(read()).toEqual(Buffer.from("Prop Oak {\n coords 1 0 0.0000\n angleY 0.0001\n}\n"));
});

it("removes whole entities and individual group members without disturbing neighbors", () => {
  const group = "$grp Prop {\r\n Seed {\r\n  angleY 0\r\n }\r\n Sprout { }\r\n}";
  put(A, "\uFEFF" + simple + group);
  apply({ action: "remove", property: undefined, name: "Seed" });
  const remaining = "$grp Prop {\r\n Sprout { }\r\n}";
  expect(read()).toEqual(Buffer.from("\uFEFF" + simple + remaining));
  apply({ action: "remove", property: undefined });
  expect(read()).toEqual(Buffer.from("\uFEFF" + remaining));
  refuse({ action: "remove", property: undefined }, /No entity named Oak/);
});

it("rotates a two-file CRLF set byte for byte about its named pivot", () => {
  const beforeA = "// Sample layer\nMarker Pin {\n coords 1674.24 3.38 3627.26\n angles 0 108.8 0\n}\n";
  const beforeB = '$grp Prop : "{AA00112233445566}Prefabs/Barrier.et" {\n Block {\n  coords 1674.52 3.38 3627.30\n  angleY 108.8\n }\n VineA {\n  coords 1674.640 4.38 3627.969\n  angles 0 108.8 0\n }\n VineB {\n  coords 1674.00 4.32 3627.56\n  angles 0 -108.8 0\n }\n VineC {\n  coords 1674.24 4.30 3627.16\n  angleY 0\n }\n}\n';
  const afterA = "// Sample layer\nMarker Pin {\n coords 1674.24 3.38 3627.26\n angles 0 -71.2 0\n}\n";
  const afterB = '$grp Prop : "{AA00112233445566}Prefabs/Barrier.et" {\n Block {\n  coords 1673.96 3.38 3627.22\n  angleY -71.2\n }\n VineA {\n  coords 1673.840 4.38 3626.551\n  angles 0 -71.2 0\n }\n VineB {\n  coords 1674.48 4.32 3626.96\n  angles 0 71.2 0\n }\n VineC {\n  coords 1674.24 4.30 3627.36\n  angleY 180\n }\n}\n';
  put(A, crlf(beforeA));
  put(B, crlf(beforeB));
  const result = apply(rotate(180, { files: [A, B], names: ["Pin", "Block", "VineA", "VineB", "VineC"], about: "Pin" }));
  expect(result.files.map((f: { changedLines: number }) => f.changedLines)).toEqual([1, 8]);
  expect(read()).toEqual(Buffer.from(crlf(afterA)));
  expect(read(B)).toEqual(Buffer.from(crlf(afterB)));
});

it("checks every input hash before any write and refuses stale or missing hashes", () => {
  put(B, simple.replace("Oak", "Fir"));
  const files = [A, B];
  const expectedSha256 = hashes({ files });
  refuse({ files, apply: true }, /Missing expected SHA-256 for a\.layer/);
  refuse({ files, apply: true, expectedSha256: { [A]: expectedSha256[A] } }, /Missing expected SHA-256 for b\.LAYER/);
  put(B, "\n" + read(B).toString());
  refuse({ files, apply: true, expectedSha256 }, /Stale SHA-256 for b\.LAYER/);
  expect(apply({ files }).files.map((f: { status: string }) => f.status)).toEqual(["written", "unchanged"]);
  expect(read()).toEqual(Buffer.from(simple.replace("coords 0 2.000 1", "coords 0 2 3")));
});

it("refuses apply while the mocked Workbench has the addon loaded", () => {
  const expectedSha256 = hashes();
  mock.processes.mockReturnValue([{ pid: 4321, cmd: `Workbench -gproj "${join(projectPath, "sample.gproj")}" -addonsDir "${config.projectPath}"` }]);
  refuse({ apply: true, expectedSha256 }, /Workbench PID 4321/);
});

it.skipIf(process.platform !== "win32")("uses the Workbench inventory guard for dependencies, unknown inventory and unrelated projects", () => {
  const unrelated = join(config.projectPath, "unrelated");
  mkdirSync(unrelated);
  const otherGproj = join(unrelated, "unrelated.gproj");
  const header = 'GameProject {\n ID "Unrelated"\n GUID "1111111111111111"\n';
  writeFileSync(otherGproj, header + ' Dependencies {\n  "0123456789ABCDEF"\n }\n}\n');
  const expectedSha256 = hashes();
  const part = { apply: true, expectedSha256 };
  mock.processes.mockReturnValue([{ pid: 4321, cmd: `Workbench -gproj "${otherGproj}" -addonsDir "${config.projectPath}"` }]);
  refuse(part, /Workbench PID 4321 loaded this addon as a dependency/);
  mock.processes.mockImplementationOnce(() => { throw new Error("inventory unavailable"); });
  refuse(part, /running Workbenches could not be read.*inventory unavailable/);
  mock.processes.mockReturnValueOnce([{ pid: 4321, cmd: "Workbench" }]);
  refuse(part, /project of Workbench PID 4321 cannot be read/);
  writeFileSync(otherGproj, header + "}\n");
  expect(apply().files[0].status).toBe("written");
  expect(read()).toEqual(Buffer.from(simple.replace("coords 0 2.000 1", "coords 0 2 3")));
});

it("reports the failed second rename and restores the first file", () => {
  put(B, simple.replace("Oak", "Fir"));
  const part = rotate(90, { files: [A, B], names: ["Oak", "Fir"] });
  const expectedSha256 = hashes(part);
  const first = read(), second = snapshot()[B];
  mock.rename.mockImplementation((_from, to) => { if (to === join(projectPath, B)) throw new Error("injected rename failure"); });
  const r = call({ ...part, apply: true, expectedSha256 });
  expect(r.isError).toBe(true);
  expect(r.content[0].text).toBe("b.LAYER: injected rename failure.\na.layer: restored\nb.LAYER: unchanged");
  expect(read()).toEqual(first);
  expect(snapshot()[B]).toEqual(second);
  expect(readdirSync(projectPath).sort()).toEqual([A, B, "sample.gproj"].sort());
});

it("checks current bytes immediately before rename and restores earlier files", () => {
  const C = "c.layer";
  put(B, simple.replace("Oak", "Fir"));
  put(C, simple.replace("Oak", "Elm"));
  const part = rotate(90, { files: [A, B, C], names: ["Oak", "Fir", "Elm"] });
  const expectedSha256 = hashes(part);
  const external = read(B).toString() + "// external change\n";
  const last = snapshot()[C];
  mock.writeTemp.mockImplementationOnce(() => {}).mockImplementationOnce(() => put(B, external));
  const r = call({ ...part, apply: true, expectedSha256 });
  expect(r.isError).toBe(true);
  expect(r.content[0].text).toMatch(/^b\.LAYER: File changed:[^\n]+\na\.layer: restored\nb\.LAYER: still changed \(not replaced by this call\)\nc\.layer: unchanged$/);
  expect(read()).toEqual(Buffer.from(simple));
  expect(read(B)).toEqual(Buffer.from(external));
  expect(snapshot()[C]).toEqual(last);
  expect(mock.rename.mock.calls.map(([, to]) => to)).toEqual([join(projectPath, A), join(projectPath, A)]);
});

it("treats a read-back mismatch as failure and restores in reverse order", () => {
  put(B, simple.replace("Oak", "Fir"));
  const part = rotate(90, { files: [A, B], names: ["Oak", "Fir"] });
  const expectedSha256 = hashes(part);
  const originals = [read(), read(B)];
  mock.rename.mockImplementation((_from, to) => {
    if (to === join(projectPath, B) && mock.rename.mock.calls.length === 2) {
      mock.readFd.mockReturnValueOnce(Buffer.from("injected read-back mismatch"));
    }
  });
  const r = call({ ...part, apply: true, expectedSha256 });
  expect(r.isError).toBe(true);
  expect(r.content[0].text).toBe("b.LAYER: Written bytes or identity differ from the plan.\na.layer: restored\nb.LAYER: restored");
  expect([read(), read(B)]).toEqual(originals);
  expect(mock.rename.mock.calls.map(([, to]) => to)).toEqual([A, B, B, A].map(f => join(projectPath, f)));
});

it.each([false, true])("reports still changed if restore fails or would overwrite another writer: %s", external => {
  put(B, simple.replace("Oak", "Fir"));
  const part = rotate(90, { files: [A, B], names: ["Oak", "Fir"] });
  const expectedSha256 = hashes(part);
  const second = snapshot()[B];
  const changed = simple.replace("0 2.000 1", "1 2.000 0").replace("012.00", "102.00");
  const externalBytes = changed + "// external addition\n";
  mock.rename.mockImplementation((_from, to) => {
    if (to === join(projectPath, B)) {
      if (external) put(A, externalBytes);
      throw new Error("injected rename failure");
    }
    if (!external && mock.rename.mock.calls.length > 1) throw new Error("injected restore failure");
  });
  const r = call({ ...part, apply: true, expectedSha256 });
  expect(r.isError).toBe(true);
  expect(r.content[0].text).toMatch(external
    ? /a\.layer: still changed \(File changed: [^\n]+\)\nb\.LAYER: unchanged$/
    : /a\.layer: still changed \(injected restore failure\)\nb\.LAYER: unchanged$/);
  expect(mock.rename).toHaveBeenCalledTimes(external ? 2 : 3);
  expect(read()).toEqual(Buffer.from(external ? externalBytes : changed));
  expect(snapshot()[B]).toEqual(second);
});

it("reports unverified if a changed alias cannot be resolved again", () => {
  put(B, simple.replace("Oak", "Fir"));
  const alias = "inside/b.LAYER";
  const dir = join(projectPath, "inside");
  symlinkSync(projectPath, dir, "junction");
  const part = rotate(90, { files: [A, alias], names: ["Oak", "Fir"] });
  const expectedSha256 = hashes(part);
  mock.rename.mockImplementationOnce(() => renameSync(dir, dir + "-moved"));
  const r = call({ ...part, apply: true, expectedSha256 });
  expect(r.isError).toBe(true);
  expect(r.content[0].text).toMatch(/a\.layer: restored\ninside\/b\.LAYER: unverified/);
  expect(read()).toEqual(Buffer.from(simple));
  expect(read(B)).toEqual(Buffer.from(simple.replace("Oak", "Fir")));
});

it("refuses protected addons, Workshop, game and Tools roots without writing", () => {
  const expectedSha256 = hashes();
  const part = { apply: true, expectedSha256 };
  config.protectedAddons = ["Example"];
  refuse(part, /protected/);
  config.protectedAddons = [];
  for (const key of ["workshopPath", "gamePath", "workbenchPath"] as const) {
    const old = config;
    config = { ...config, [key]: projectPath };
    refuse(part, /Refused/);
    config = old;
  }
});

it("refuses traversal, links escaping the addon, nonlayers and resolved duplicates", () => {
  const outside = join(root, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, A), simple);
  const before = readFileSync(join(outside, A));
  symlinkSync(outside, join(projectPath, "outside"), "junction");
  symlinkSync(projectPath, join(projectPath, "inside"), "junction");
  put("wrong.ent", simple);
  refuse({ files: ["../../outside/a.layer"] }, /'\.\.'/);
  refuse({ files: ["outside/a.layer"] }, /outside the addon/);
  refuse({ files: ["wrong.ent"] }, /Expected a \.layer/);
  refuse({ files: [A, "inside/a.layer"] }, /Duplicate layer path/);
  expect(readFileSync(join(outside, A))).toEqual(before);
});

it("refuses unlisted add.file, a linked nonlayer and duplicate file identities", () => {
  put(B, "");
  const part = { action: "add" as const, name: undefined, property: undefined, value: undefined, text: "Prop Fir {}" };
  refuse({ ...part, file: B }, /file must be one of files/);
  linkSync(join(projectPath, A), join(projectPath, "hard.layer"));
  refuse({ files: [A, "hard.layer"] }, /Duplicate layer file identity/);
  symlinkSync(projectPath, join(projectPath, "inside"), "junction");
  apply({ ...part, files: ["inside/b.LAYER"], file: B });
  expect(read(B)).toEqual(Buffer.from("Prop Fir {}"));
});

it("refuses a file symlink to a nonlayer", ctx => {
  try {
    symlinkSync(join(projectPath, "sample.gproj"), join(projectPath, "alias.layer"), "file");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EPERM") ctx.skip();
    throw e;
  }
  refuse({ files: ["alias.layer"] }, /Resolved path is not a \.layer file/);
});

it("refuses a malformed layer with its parser line and message", () => {
  put(A, "Prop Oak {\n coords 0 1 2\n");
  refuse({}, /a\.layer: line 1: '\{' never closed/);
});
