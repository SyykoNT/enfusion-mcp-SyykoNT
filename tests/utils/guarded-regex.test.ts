import { describe, it, expect } from "vitest";
import { regexAll, guardedTest } from "../../src/utils/guarded-regex.js";

describe("caller regexes run in a worker with a deadline", () => {
  it("tests and execs a batch", () => {
    expect([...regexAll(/b/i, ["abc", "xyz", "B"])]).toEqual([1, 0, 1]);
    expect(regexAll(/(?<k>\w+)=(\d+)/g, ["a=1 b=2", "none"], true)).toEqual([
      { n: 2, kept: [{ all: ["a=1", "a", "1"], groups: { k: "a" } }, { all: ["b=2", "b", "2"], groups: { k: "b" } }] },
      { n: 0, kept: [] },
    ]);
    expect(regexAll(/(?<c>.)/, ["abc", "de"], true, undefined, 2)).toEqual([
      { n: 3, kept: [{ all: ["a", "a"], groups: { c: "a" } }, { all: ["b", "b"], groups: { c: "b" } }] },
      { n: 2, kept: [] },
    ]);
  });

  it("stops a catastrophic pattern at the deadline and works again afterwards", () => {
    const t0 = Date.now();
    expect(() => regexAll(/^(a+)+$/, ["a".repeat(40) + "!"], false, 300)).toThrow(/ran past 300 ms/);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect([...regexAll(/a/, ["a"])]).toEqual([1]);
  });

  it("guardedTest answers one string at a time", () => {
    const t = guardedTest(/^m_/);
    expect([t("m_x"), t("x"), t("m_x")]).toEqual([true, false, true]);
  });

  it("is quick enough to call per object once primed", () => {
    const t = guardedTest(/^k/);
    const keys = Array.from({ length: 2000 }, (_, i) => `k${i}`);
    const t0 = Date.now();
    t.prime(keys);
    for (const k of keys) expect(t(k)).toBe(true);
    expect(Date.now() - t0).toBeLessThan(3000);
  });
});
