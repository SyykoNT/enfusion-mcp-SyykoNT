import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkLayer, lobbyDrift, lobbyRing, scaled, STOCK_BORDER, type Point } from "../../src/coalition/game-border.js";

type Pair = [string | number, string | number];
const fixture = readFileSync(new URL("../fixtures/border/shape.layer", import.meta.url), "utf8");
const A: Pair[] = [[100, 100], [100, 800], [400, 1200], [1000, 900], [1200, 300], [700, 150]];
const A4: Pair[] = [[100, 100], [1, 800], [400, 2998], [3996, 900], [1200, 300], [700, 150]];
const size: Point = [scaled(4000), scaled(3000)];
const pts = (p: Pair[]): Point[] => p.map(([x, z]) => [scaled(x), scaled(z)]);
const points = (p: Pair[]) => `Points {\n${p.map(([x, z]) => `ShapePoint {\nPosition ${x} 0 ${z}\n}`).join("\n")}\n}`;
const layer = (p: Pair[], fields = "", head = `COA_GameBorder TestBorder : "${STOCK_BORDER}"`) =>
  `${head} {\n${fields}\n${points(p)}\n}`;
const scan = (text: string, map?: Point) => checkLayer(Buffer.from(text), "fixture.layer", map);
const result = (text: string, map?: Point) => {
  const r = scan(text, map);
  expect(r.errors).toEqual([]);
  expect(r.borders).toHaveLength(1);
  return r.borders[0];
};
const good = (text: string, map?: Point) => {
  const b = result(text, map);
  if (b.status === "refused") throw new Error(b.error);
  return b;
};
const rules = (text: string, map?: Point) => good(text, map).rules;
const failed = (text: string, map?: Point) => rules(text, map).filter((r) => r.status === "fail").map((r) => r.rule);

describe("game border rules", () => {
  it("C1 names R1, R3 and the inset failures on invented layers, and passes Shape A", () => {
    expect(failed(layer(A, "m_bReversed 0"), size)).toContain(1);
    expect(failed(layer([[0, 3000], ...A.slice(1)]), size)).toContain(3);
    expect(failed(layer(A4), size)).toEqual([4, 6]);
    expect(good(fixture, size).status).toBe("pass");
    expect(rules(fixture, size).map((r) => r.status)).toEqual(Array(7).fill("pass"));
  });
  it("C2 keeps R3, R4 and R6 incomplete without size", () => {
    const b = good(fixture);
    expect(b.status).toBe("incomplete");
    expect(b.rules.filter((r) => r.status === "incomplete").map((r) => r.rule)).toEqual([3, 4, 6]);
  });
  it("C3 still fails known west clearance without size", () => {
    expect(failed(layer(A4))).toEqual([4, 6]);
  });
  it("C4 rejects counter-clockwise winding and prints positive area", () => {
    expect(rules(layer([...A].reverse()), size)[1]).toMatchObject({ status: "fail", detail: expect.stringMatching(/signed area [1-9]/) });
  });
  it("C5 refuses a rotated start under R3", () => {
    expect(failed(layer([...A.slice(1), A[0]]), size)).toEqual([3]);
  });
  it.each([
    ["crosses an edge", [[-20, -20], [-21, 0], [0, -21], [10, 10]], /E2/],
    ["touches a vertex", [[-20, -20], [-21, 0], [-10, -10], [0, -21]], /E2, E3/],
    ["touches the closing edge", [[-20, -20], [-21, 0], [0, -21], [-10, -10]], /E4/],
  ] as [string, Pair[], RegExp][])("C6 bridge %s", (_name, p, edge) => {
    expect(rules(layer(p), size)[2]).toMatchObject({ status: "fail", detail: expect.stringMatching(edge) });
    expect(rules(layer(p), size)[2].detail).toContain("bridge touches or crosses");
  });
  it.each([[0, 100], [100, 0]] as Pair[])("C7 reports both reasons for first corner (%s, %s)", (x, z) => {
    const r = rules(layer([[x, z], ...A.slice(1)]), size)[2];
    expect(r.status).toBe("fail");
    expect(r.detail).toContain("0 m from nearest known map edge");
    expect(r.detail).toContain("bridge runs along");
  });
  it("C8 distinguishes thresholds down to a nanometre, including the closing pair", () => {
    for (const [x, want] of [["1", "fail"], ["1.000000001", "pass"]]) {
      expect(rules(layer([[x, 100], ...A.slice(1)]), size)[2].status).toBe(want);
    }
    for (const [x, want] of [["50", "pass"], ["49.999999999", "fail"]]) {
      expect([3, 5].map((i) => rules(layer([[x, 100], ...A.slice(1)]), size)[i].status)).toEqual([want, want]);
    }
    for (const [v, want] of [["100.1", "pass"], ["100.099999999", "fail"]]) {
      expect(rules(layer([A[0], [100, v], ...A.slice(1)]), size)[4].status).toBe(want);
      expect(rules(layer([...A, [v, 100]]), size)[4].status).toBe(want);
    }
    expect(rules(layer([A[0], [100, "110"], ...A.slice(1)]), size)[4].detail).not.toContain("WARNING");
    expect(rules(layer([A[0], [100, "109.999999999"], ...A.slice(1)]), size)[4].detail).toContain("WARNING");
  });
  it("C30 ignores non-neighbours 0.02 m apart but fails R5 for a 0.05 m closing pair", () => {
    const concave = readFileSync(new URL("../fixtures/border/concave.layer", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const r = good(concave, size);
    expect(r.status).toBe("pass");
    expect(r.rules[4]).toMatchObject({ status: "pass", detail: expect.stringContaining("min L1 distance 20 m") });
    expect(r.rules[4].detail).not.toContain("WARNING");
    const closing = concave.replace("Position 120 0 100\n  }", "Position 120 0 100\n  }\n  ShapePoint {\n   Position 100.05 0 100\n  }");
    expect(rules(closing, size)[4]).toMatchObject({
      status: "fail", detail: expect.stringMatching(/0\.05 m \(P9\/P1;.*WARNING/),
    });
  });
  it.each([
    ["a bow tie", [[100, 100], [200, 200], [100, 200], [200, 100]], /E1\/E3/],
    ["non-adjacent edges touching", [[100, 100], [100, 200], [200, 200], [100, 150], [200, 100]], /E1\/E3/],
    ["a touch on the closing edge", [[100, 100], [100, 200], [150, 100], [200, 200], [200, 100]], /E2\/E5/],
    ["adjacent overlap", [[100, 100], [100, 200], [100, 150], [200, 100]], /E1\/E2 overlap/],
    ["a zero-length edge", [[100, 100], [100, 100], [100, 200], [200, 100]], /E1 has zero length/],
  ] as [string, Pair[], RegExp][])("C9 R7 identifies %s", (_name, p, reason) => {
    expect(rules(layer(p), size)[6]).toMatchObject({ status: "fail", detail: expect.stringMatching(reason) });
  });
  it("C9 keeps a one-nanometre near miss exact in on-segment checks", () => {
    const p: Pair[] = [[9900000, 9900000], [9900000, 9900100], [9900100, 9900100],
      ["9900000.000000001", 9900050], [9900100, 9900000]];
    expect(rules(layer(p), size)[6].status).toBe("pass");
  });
  it("C10 finds derived, overridden, legacy, named and grouped placements", () => {
    expect(rules(layer(A, "", 'COA_GameBorder Derived : "{00}Derived.et"'), size)[0].detail).toContain("Derived.et");
    expect(failed(layer(A, "", 'COA_GameBorder Derived : "{00}Derived.et"'), size)).toEqual([1]);
    expect(rules(layer(A, "m_bReversed 1"), size)[0]).toMatchObject({ status: "fail", detail: expect.stringContaining("override 1") });
    for (const name of ["GameBoundry", "GameBoundry_2", "GameBoundry_2.et", "gaMeborder.ET"]) {
      expect(failed(layer(A, "", `GenericEntity "${name}"`), size)).toEqual([1]);
    }
    const grouped = scan(`$grp COA_GameBorder : "${STOCK_BORDER}" {\nOne {\n${points(A)}\n}\nTwo {\n${points(A)}\n}\n}`, size);
    expect(grouped.borders.map((b) => [b.name, b.status])).toEqual([["One", "pass"], ["Two", "pass"]]);
    expect(grouped.borders[0].id).toBe("fixture.layer:2");
  });
  it("C12 adds both parent translations and local coordinates exactly", () => {
    const nested = `GenericEntity Outer {\ncoords 1.000000001 7 3\n{\nGenericEntity Inner {\ncoords 4 8 6.000000001\n{\n${fixture}\n}\n}\n}\n}`;
    expect(good(nested, size).points).toEqual(pts(A.map(([x, z]) => [`${Number(x) + 5}.000000001`, `${Number(z) + 9}.000000001`])));
  });
  it.each(["angles 0 1 0", "angleX 1", "angleY 1", "angleZ 1", "scale 1.5"])("C13 refuses %s on the border", (field) => {
    expect(result(layer(A, field), size)).toMatchObject({ status: "refused", error: expect.stringContaining(`TestBorder: non-identity ${field.split(" ")[0]}`) });
  });
  it("C13 names a rotated grandparent and accepts identity values", () => {
    expect(result(`GenericEntity Grandparent {\nangleY 45\n{\nGenericEntity Parent {\n{\n${fixture}\n}\n}\n}\n}`, size))
      .toMatchObject({ status: "refused", error: expect.stringContaining("Grandparent: non-identity angleY") });
    expect(good(layer(A, "angleY 0\nscale 1"), size).status).toBe("pass");
  });
  it.each([
    ["repeated coords", layer(A, "coords 0 0 0\ncoords 0 0 0")],
    ["repeated ancestor angle", `GenericEntity Parent {\nangleY 0\nangleY 0\n{\n${fixture}\n}\n}`],
    ["inherited append", fixture.replace("Points {", "Points + {")],
    ["missing Points", "COA_GameBorder Missing {\n}"],
    ["missing Position", fixture.replace("Position 100 0 100", "")],
  ])("C14 refuses %s without a rule verdict", (_label, text) => {
    const b = result(text, size);
    expect(b.status).toBe("refused");
    expect(b).not.toHaveProperty("rules");
  });
  it.each(["12345678", "1.0000000001", "1e12", "NaN", "1e400"])("C15 refuses point token %s", (value) => {
    const s = scan(fixture.replace("100 0 100", `${value} 0 100`), size);
    expect(s.errors.length > 0 || s.borders[0]?.status === "refused").toBe(true);
  });
  it("C15 caps a border at 1024 points", () => {
    expect(result(layer(Array.from({ length: 1025 }, (_, i) => [i, 100])), size).status).toBe("refused");
  });
  it("matches synthetic Lobby LF and CRLF blob IDs and flags missing or changed files", () => {
    const hash = "ce013625030ba8dba906f756967f9e9ca394464a";
    expect(lobbyDrift(Buffer.from("hello\n"), hash)).toContain("matches");
    expect(lobbyDrift(Buffer.from("hello\r\n"), hash)).toContain("matches");
    expect(lobbyDrift(Buffer.from("other\n"), hash)).toContain("WARNING");
    expect(lobbyDrift(null, hash)).toContain("no COA_BorderBase.c");
  });
  it("models the Lobby's earlier-point drop and reversed ring without dropping a closing pair", () => {
    const p = pts([[100, 100], ["100.01", 100], [120, 160], [150, 150], ["100.02", 100]]);
    expect(lobbyRing(p, size, false)).toEqual(p.slice(1));
    const closing = [p[0], ...p.slice(2)];
    expect(lobbyRing(closing, size, true)).toEqual([
      p[0], [0n, 0n], [size[0], 0n], size, [0n, size[1]], [0n, 0n], ...closing,
    ]);
  });
});
