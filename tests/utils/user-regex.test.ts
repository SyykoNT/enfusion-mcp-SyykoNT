import { describe, it, expect } from "vitest";
import { userRegex, inlineFlags } from "../../src/utils/user-regex.js";

describe("userRegex", () => {
  it("turns a leading (?i) into the i flag and leaves other patterns alone", () => {
    expect(inlineFlags("(?i)truck", "gm")).toEqual({ source: "truck", flags: "gmi" });
    expect(inlineFlags("(?i)truck", "i")).toEqual({ source: "truck", flags: "i" });
    expect(inlineFlags("a(?i)b", "")).toEqual({ source: "a(?i)b", flags: "" });
    expect(userRegex("(?i)conflict").test("CONFLICT_Everon")).toBe(true);
    expect(userRegex("conflict").test("CONFLICT")).toBe(false);
    expect(() => userRegex("(")).toThrow();
  });
});
