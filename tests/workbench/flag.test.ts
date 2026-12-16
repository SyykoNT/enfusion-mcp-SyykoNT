import { expect, it } from "vitest";
import { flag } from "../../src/workbench/protocol.js";

it("reads only numeric and boolean flags", () => {
  for (const value of [true, 1]) expect(flag(value)).toBe(true);
  for (const value of [false, 0]) expect(flag(value)).toBe(false);
  for (const value of [undefined, null, "1", "0", "true", 2, -1, {}]) expect(flag(value)).toBeUndefined();
});
