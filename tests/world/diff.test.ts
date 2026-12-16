import { describe, expect, it } from "vitest";
import { parseAll } from "../../src/formats/enfusion-text.js";
import { addFile, compareWorlds, emptyWorld, literal, renderReport, summarizeWorld, type ReportMeta } from "../../src/world/diff.js";

const meta = (): ReportMeta => ({ mode: "diff", files: [], warnings: [] });
const entity = (body = "", name = "", prefab = "", type = "Thing") =>
  `${type}${name ? ` ${name}` : ""}${prefab ? ` : "${prefab}"` : ""} {\n${body}\n}\n`;
const world = (layers: Record<string, string>) => {
  const w = emptyWorld();
  for (const [layer, content] of Object.entries(layers)) addFile(w, `${layer}.layer`, parseAll(content), layer);
  return w;
};
const diff = (a: string, b: string, radius = 1, threshold = 0.01) =>
  compareWorlds(world({ A: a }), world({ A: b }), meta(), radius, threshold);
const at = (n: number, extra = "", name = "", p = "Prefab.et") => entity(`coords ${n} 0 0\n${extra}`, name, p);
const children = (...es: string[]) => `{\n${es.join("")}}\n`;
const p = (v: string) => at(0, `value ${v}`);
const kindsZero = { added: 0, removed: 0, moved: 0, renamed: 0, rotated: 0, class: 0, prefab: 0, layer: 0,
  coordsAdded: 0, coordsRemoved: 0, anglesAdded: 0, anglesRemoved: 0, changed: 0, header: 0 };

describe("content-first matching", () => {
  it("ignores ordering of roots, group members, properties, components and children", () => {
    const group = `$grp Thing : "Prefab.et" {
      One { coords 0 0 0 }
      Two { coords 1 0 0 }
    }\n`;
    const parts = (v: string[]) => `components {\n${v.map(n => `TestComponent "{${n}}" { property ${n} }`).join("\n")}\n}\n`;
    const a = entity(`left 1\nright 2\n${parts(["111", "222"])}${children(entity("", "KidA"), entity("", "KidB"))}`, "Parent");
    const b = entity(`right 2\nleft 1\n${parts(["222", "111"])}${children(entity("", "KidB"), entity("", "KidA"))}`, "Parent");
    for (const next of [group.replace(/One.*\n\s+Two.*/, "Two { coords 1 0 0 }\nOne { coords 0 0 0 }") + b, b + at(1, "", "Two") + at(0, "", "One")]) {
      const r = diff(group + a, next);
      expect(r).toMatchObject({ complete: true, changed: false, totals: { before: 5, after: 5, ...kindsZero } });
    }
  });

  it("pairs coincident roots by canonical content, including child content", () => {
    const old = p("1") + p("2");
    expect(diff(old, p("2") + p("1")).totals).toMatchObject(kindsZero);
    const changed = diff(old, p("3") + p("2"));
    expect(changed.totals).toMatchObject({ ...kindsZero, changed: 1 });
    expect(changed.layers[0].changed[0].properties).toEqual([{ path: "value", before: "1", after: "3" }]);
    const a = at(0, children(entity("value 1"))), b = at(0, children(entity("value 2")));
    expect(diff(a + b, b + a)).toMatchObject({ changed: false, totals: { before: 4, after: 4, ...kindsZero } });
  });

  it("pairs equal copies in their own layer before crossing layers", () => {
    const a = world({ A: p("1"), B: p("1") });
    const identical = compareWorlds(a, world({ B: p("1"), A: p("1") }), meta(), 1, 0);
    expect(identical.totals).toMatchObject({ before: 2, after: 2, ...kindsZero });
    const r = compareWorlds(a, world({ C: p("1"), B: p("1") }), meta(), 1, 0);
    expect(r.totals).toMatchObject({ ...kindsZero, layer: 1 });
    expect(r.layers[2].changed[0].details?.layer).toEqual({ before: "A", after: "C" });
  });

  it("breaks nearest ties in the original layer even with B first", () => {
    const r = compareWorlds(world({ A: p("1"), B: p("1") }), world({ B: p("2"), A: p("2") }), meta(), 1, 0);
    expect(r.totals).toMatchObject({ ...kindsZero, changed: 2 });
  });

  it("chooses the same old contender regardless of old source order", () => {
    for (const a of [at(-1) + at(1), at(1) + at(-1)]) {
      const r = diff(a, at(0));
      expect(r.totals).toMatchObject({ ...kindsZero, moved: 1, removed: 1 });
      expect(r.layers[0].removed[0].entity).toContain("@ 1 0 0");
    }
  });
});

describe("identity and reporting", () => {
  it("counts names among the unpaired after unique IDs take priority", () => {
    const a = at(0, "ID 1", "Same", "A.et"), b = at(0, "", "Same", "B.et"), c = at(0, "", "Same", "C.et");
    const r = diff(a + b, c + a);
    expect(r.totals).toMatchObject({ ...kindsZero, prefab: 1 });
    expect(r.layers[0].changed[0].details?.prefab).toEqual({ before: "B.et", after: "C.et" });
    expect(r.warnings).toEqual(["Duplicate name: Same"]);
  });

  it("keeps each unique ID pair final even when all names are duplicates", () => {
    const a = at(0, "ID A\nvalue 2", "Same") + at(0, "ID B\nvalue 3", "Same");
    const b = at(0, "ID B\nvalue 3", "Same") + at(0, "ID A\nvalue 4", "Same");
    const r = diff(a, b);
    expect(r.warnings).toEqual(["Duplicate name: Same"]);
    expect(r.totals).toMatchObject({ ...kindsZero, changed: 1 });
    expect(r.layers[0].changed[0].properties).toEqual([{ path: "value", before: "2", after: "4" }]);
  });

  it("warns on duplicate IDs and names without using them as pairing keys", () => {
    const a = at(0, "ID 1", "Same"), b = at(2, "ID 1", "Same");
    const r = diff(a + b, a + at(9, "ID 1", "Same"));
    expect(r.warnings).toEqual(["Duplicate ID: 1", "Duplicate name: Same"]);
    expect(r.totals).toMatchObject({ ...kindsZero, removed: 1, added: 1 });
  });

  it("retains an ID match at 3 m with radius 1 and applies thresholds only to reporting", () => {
    for (const [threshold, moved] of [[0.01, 1], [5, 0]]) {
      const r = diff(at(0, "ID 1"), at(3, "ID 1"), 1, threshold);
      expect(r.totals).toMatchObject({ ...kindsZero, moved });
      expect(r.changed).toBe(Boolean(moved));
    }
  });

  it.each([
    [0, 0, 0, 0], [0, 0.001, 1, 0], [1, 1, 0, 1], [1, 1.01, 1, 0], [1, 0.4, 0, 1],
  ])("tests the radius %s at a displacement of %s", (radius, distance, unmatched, moved) => {
    const r = diff(at(0), at(distance), radius);
    expect(r.totals).toMatchObject({ ...kindsZero, removed: unmatched, added: unmatched, moved });
  });

  it.each([[0.01, 0], [0.011, 1]])("requires strict threshold at %s", (distance, moved) => {
    expect(diff(at(0, "", "Same"), at(distance, "", "Same"), 0, 0.01).totals).toMatchObject({ ...kindsZero, moved });
  });

  it("refuses a nearest match when only one entity has coordinates", () => {
    expect(diff(entity("", "", "Prefab.et"), at(0)).totals).toMatchObject({ ...kindsZero, added: 1, removed: 1 });
  });

  it("uses distance zero for two coordinate-less entities of the same class", () => {
    expect(diff(entity("value 1"), entity("value 2"), 0).totals).toMatchObject({ ...kindsZero, changed: 1 });
  });

  it("pairs renamed entities in the same bucket with no ID, not across prefabs", () => {
    expect(diff(at(0, "", "Old"), at(0, "", "New")).totals).toMatchObject({ ...kindsZero, renamed: 1 });
    expect(diff(at(0, "", "Old"), at(0, "", "New", "Other.et")).totals).toMatchObject({ ...kindsZero, added: 1, removed: 1 });
    expect(diff(at(0, "ID 1", "Old"), at(0, "ID 1", "New", "Other.et")).totals).toMatchObject({ ...kindsZero, renamed: 1, prefab: 1 });
  });

  it("compares ID as an ordinary property of a name pair", () => {
    const r = diff(at(0, "ID X", "Same"), at(0, "ID Y", "Same"));
    expect(r.totals).toMatchObject({ ...kindsZero, changed: 1 });
    expect(r.layers[0].changed[0].properties).toEqual([{ path: "ID", before: "X", after: "Y" }]);
  });

  it("pairs names and equal unnamed copies across layer names", () => {
    for (const text of [p("1"), at(0, "", "One")]) {
      const r = compareWorlds(world({ A: text }), world({ B: text }), meta(), 1, 0);
      expect(r.totals).toMatchObject({ ...kindsZero, layer: 1 });
    }
  });

  it("scopes reused child IDs to their paired parents and labels relative movement", () => {
    const body = (id: string, loc: number) => entity(children(at(loc, "ID 1")), id);
    const r = diff(body("P", 0) + body("Q", 4), body("Q", 4) + body("P", 3));
    expect(r.totals).toMatchObject({ before: 4, after: 4, ...kindsZero, moved: 1 });
    expect(r.layers[0].moved[0]).toMatchObject({ parents: ["Thing P"], details: { moved: { parentRelative: true, distance: 3 } } });
    expect(r.warnings).toEqual([]);
  });

  it("reports a child changing parents as a removal and an addition", () => {
    const child = children(at(0, "ID 1"));
    const r = diff(entity(child, "P") + entity("", "Q"), entity("", "P") + entity(child, "Q"));
    expect(r.totals).toMatchObject({ ...kindsZero, added: 1, removed: 1 });
    expect(r.layers[0]).toMatchObject({ added: [{ parents: ["Thing Q"] }], removed: [{ parents: ["Thing P"] }] });
  });

  it("counts all removed descendants and lists only the top entity in Markdown", () => {
    const r = diff(entity(children(entity("", "KidA"), entity("", "KidB"), entity("", "KidC")), "Parent"), "");
    expect(r.totals).toMatchObject({ ...kindsZero, before: 4, removed: 4 });
    const text = renderReport(r, "markdown", 200);
    expect(text).toContain("and 3 child entities");
    expect(text).not.toContain("Kid");
    expect(JSON.parse(renderReport(r, "json", 200)).layers[0].removed).toHaveLength(4);
  });
});

describe("verdict, headers and properties", () => {
  it.each([['"01"', '"1"'], ['"1"', "1"], ["1", "1.0"], ["1", "2"]])("keeps scalar text %s versus %s", (before, after) => {
    const r = diff(p(before), p(after));
    expect(r).toMatchObject({ changed: true, totals: { ...kindsZero, changed: 1 } });
    expect(r.layers[0].changed[0].properties).toEqual([{ path: "value", before, after }]);
  });
  it.each([
    ["class", entity("", "Name"), entity("", "Name", "", "Other"), { before: "Thing", after: "Other" }],
    ["coordsAdded", entity("", "Name"), entity("coords 1 2 3", "Name"), { after: [1, 2, 3] }],
    ["coordsRemoved", entity("coords 1 2 3", "Name"), entity("", "Name"), { before: [1, 2, 3] }],
    ["anglesRemoved", at(0, "angles 1 2 3", "Name"), at(0, "", "Name"), { before: [1, 2, 3] }],
    ["anglesAdded", at(0), at(0, "angles 1 2 3"), { after: [1, 2, 3] }],
    ["rotated", at(0, "angles 1 2 3"), at(0, "angles 3 2 1"), { before: [1, 2, 3], after: [3, 2, 1] }],
  ] as const)("reports %s with its values", (kind, a, b, values) => {
    const r = diff(a, b);
    expect(r).toMatchObject({ changed: true, totals: { ...kindsZero, [kind]: 1 } });
    expect(r.layers[0].changed[0].details?.[kind]).toMatchObject(values);
  });

  it.each([
    ["Items", "Items + { 1 2 }", "Items { 1 2 }", "true", "false"],
    ["Item", 'Item C "{A}" : "{B}a.conf" { }', 'Item C "{A}" : "{C}b.conf" { }', "{B}a.conf", "{C}b.conf"],
    ["Points", "Points { 1 2 }", "Points { 2 1 }", '["1","2"]', '["2","1"]'],
    ["components.Test{AB}.value", 'components { Test "{AB}" { value 1 } }', 'components { Test "{AB}" { value 2 } }', "1", "2"],
  ])("compares %s as canonical content", (path, a, b, before, after) => {
    const r = diff(entity(a), entity(b));
    expect(r).toMatchObject({ changed: true, totals: { ...kindsZero, changed: 1 } });
    const change = r.layers[0].changed[0].properties?.[0];
    expect(change?.path).toBe(path);
    expect(change?.before).toContain(before);
    expect(change?.after).toContain(after);
  });

  it("reports added and removed members and caps properties at ten", () => {
    const r = diff(entity("Old 1"), entity("New 2"));
    expect(r.layers[0].changed[0].properties).toEqual([
      { path: "New", after: "2", before: undefined }, { path: "Old", before: "1", after: undefined },
    ]);
    const many = (v: number) => entity(Array.from({ length: 12 }, (_, n) => `property${n} ${v}`).join("\n"));
    const entry = diff(many(1), many(2)).layers[0].changed[0];
    expect(entry.properties).toHaveLength(10);
    expect(entry.omittedProperties).toBe(2);
  });

  it.each([
    ["mission.conf", 'SCR_MissionHeader { m_sDescription "Old" }', 'SCR_MissionHeader { m_sDescription "New" }', "m_sDescription", '"Old"', '"New"'],
    ["mission.conf", 'SCR_MissionHeader "{A}a.conf" {}', 'SCR_MissionHeader "{B}b.conf" {}', "(head)", "{A}a.conf", "{B}b.conf"],
    ["mission.conf", 'SCR_MissionHeader { Meta Type "{A}" { X 1 } }', 'SCR_MissionHeader { Meta Type "{A}" { X 2 } }', "Meta.X", "1", "2"],
    ["world.ent", 'SubScene { Parent "Old.ent" }', 'SubScene { Parent "New.ent" }', "Parent", '"Old.ent"', '"New.ent"'],
  ])("compares header roots: %s", (file, before, after, path, oldText, newText) => {
    const a = emptyWorld(), b = emptyWorld();
    addFile(a, file, parseAll(before), file.endsWith(".ent") ? "(world file)" : undefined);
    addFile(b, file, parseAll(after), file.endsWith(".ent") ? "(world file)" : undefined);
    const r = compareWorlds(a, b, meta(), 1, 0.01);
    expect(r).toMatchObject({ complete: true, changed: true, totals: { ...kindsZero, header: 1 } });
    expect(r.header[0].path).toContain(path);
    expect(r.header[0].before).toContain(oldText);
    expect(r.header[0].after).toContain(newText);
  });
});

describe("bounded literal output", () => {
  it.each([
    "![preview](https://example.invalid/image.png)", "<https://example.invalid>",
    "https://example.invalid/image.png", "**preview**", "start```end|tail",
  ])("wraps %s in one literal code span", value => {
    const run = value.includes("```") ? "````" : "`";
    expect(literal(value, true)).toBe(`${run}${JSON.stringify(value).replace(/\|/g, "\\|")}${run}`);
    const r = diff(p('"old"'), p(JSON.stringify(value)));
    const renderedValue = JSON.stringify(JSON.stringify(value));
    expect(renderReport(r, "markdown", 200)).toContain(`${run}${renderedValue}${run}`);
  });

  it("escapes hostile paths and reasons in the reply and protects table cells", () => {
    const name = "# `line\n| " + "a".repeat(300);
    const info = meta();
    info.files.push({ path: name, side: "a", status: "unreadable", reason: name });
    const r = compareWorlds(world({ [name]: "" }), emptyWorld(), info, 1, 0.01);
    const text = renderReport(r, "markdown", 200);
    expect(text).toContain(literal(name, true));
    const line = text.split("\n").find(l => l.includes(literal(name, true)))!;
    expect(line.split(/(?<!\\)\|/)).toHaveLength(18);
    expect(text).toContain(literal(name) + ": " + literal(name));
    expect(text).not.toContain("a".repeat(121));
    const r2 = diff(entity('"field`|name" 1', "Same"), entity('"field`|name" 2', "Same"));
    expect(renderReport(r2, "markdown", 200)).toContain('``"field`|name"``');
  });

  it.each(["markdown", "json"] as const)("keeps %s under 256 KiB with 20,000 empty added layers", format => {
    const b = emptyWorld(), info = meta();
    for (let i = 0; i < 20000; i++) {
      const name = `layer-${i}-界`;
      addFile(b, `${name}.layer`, [], name);
      info.files.push({ path: `${name}.layer`, side: "b", status: "file added" });
    }
    const text = renderReport(compareWorlds(emptyWorld(), b, info, 1, 0.01), format, 200);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(262144);
    if (format === "json") expect(JSON.parse(text)).toMatchObject({ complete: true, changed: true, totals: { filesAdded: 20000 }, omitted: { files: 20000 } });
    else expect(text).toMatch(/filesAdded: 20000[\s\S]*and [0-9]+ more/);
  });

  it("limits lists without clipping their counts", () => {
    const text = renderReport(diff("", at(0) + at(1) + at(2)), "json", 1);
    const r = JSON.parse(text);
    expect(r).toMatchObject({ totals: { added: 3 }, omitted: { added: 2 } });
    expect(r.layers[0].added).toHaveLength(1);
  });

  it("summarizes the population by layer, class, prefab, nesting and name", () => {
    const data = world({ A: at(0, children(entity("", "Kid")), "Both") + at(1, "", "Both"), B: entity("", "", "", "Other") });
    const r = summarizeWorld(data, meta());
    expect(r.summary).toMatchObject({ population: 4, nested: 1, unnamed: 1, duplicateNames: 1,
      layers: { rows: [{ name: "A", count: 3 }, { name: "B", count: 1 }] },
      classes: { rows: [{ name: "Thing", count: 3 }, { name: "Other", count: 1 }] },
      prefabs: { rows: [{ name: "Prefab.et", count: 2 }] },
    });
  });
});
