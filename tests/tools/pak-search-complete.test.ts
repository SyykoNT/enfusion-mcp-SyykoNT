import { describe, it, expect } from "vitest";
import { classify, untilComplete, HardFailure } from "./pak-search-complete.js";

const head = (r: number, n = 3) => `pak_search_text in stack "Root" (${r} of ${n} layers, 0.1 MB searched; text 0.5 s: 1 store, 1 built, 0 fresh; match 0.0 s)`;
const reply = (...lines: string[]) => ({ text: lines.join("\n") });
const hits = ['query "findme": 2 hits in 2 files (Root 2)', "Root Scripts/Game/Root.c:1: // FindMe loose", "-- shown hits 1-2 of 2 (end)"];

const complete = reply(head(3), ...hits);
const retry = reply(head(1), "partial: true", "still building: WsMod, Root (the build goes on: call again)", ...hits);

describe("classify", () => {
  it("complete: N of N layers and no partial, building, failure or deadline line", () => {
    expect(classify(complete, 3)).toEqual({ kind: "complete" });
  });
  it("a tool error is a hard failure even when its text looks complete", () => {
    expect(classify({ ...complete, isError: true }, 3).kind).toBe("hard");
  });
  it("retry: R below N with partial: true and a still building line", () => {
    expect(classify(retry, 3)).toEqual({ kind: "retry" });
  });
  it("a skipped in line does not change a retry or a complete reply", () => {
    const skip = "skipped in WsMod: 2 files over 4 MB, past the 512 MB layer limit or unreadable";
    expect(classify(reply(head(1), skip, "partial: true", "still building: WsMod (the build goes on: call again)"), 3)).toEqual({ kind: "retry" });
    expect(classify(reply(head(3), skip, ...hits), 3)).toEqual({ kind: "complete" });
  });
  it("a text failed for line makes a retry reply a hard failure", () => {
    const r = reply(head(1), "text failed for Big: boom", "partial: true", "still building: WsMod (the build goes on: call again)");
    expect(classify(r, 3).kind).toBe("hard");
    expect(classify(reply(head(3), "text failed for Big: boom", ...hits), 3).kind).toBe("hard");
  });
  it.each<[string, { text: string; isError?: boolean }, number]>([
    ["a tool error", { text: "pak_search_text failed: boom", isError: true }, 3],
    ["a text failed line", reply(head(3), "text failed for Big: boom"), 3],
    ["no header", reply("partial: true", "still building: X"), 3],
    ["a malformed header", reply("pak_search_text in stack (many layers)"), 3],
    ["a header cut off after the layer count", reply("pak_search_text in stack \"Root\" (3 of 3 layers, ", ...hits), 3],
    ["a header cut off on the first line, a well-formed count line after it", reply("pak_search_text in stack \"Root\" (3 of 3 layers, ", head(3), ...hits), 3],
    ["a full count and a failed line with isError false", { text: [head(3), "pak_search_text failed: read error", ...hits].join("\n"), isError: false }, 3],
    ["R below N with a still building line and no partial: true", reply(head(1), "still building: X (the build goes on: call again)"), 3],
    ["a wrong layer count", reply(head(2, 2)), 3],
    ["R above N", reply(head(4, 3)), 3],
    ["search stopped at", reply(head(2), "partial: true", "search stopped at 10.0 s; layers not finished: Big"), 3],
    ["search stopped at on a full count", reply(head(3), "partial: true", "search stopped at 10.0 s; layers not finished: Big"), 3],
    ["R below N with no still building line", reply(head(1), "partial: true"), 3],
    ["N of N but still partial", reply(head(3), "partial: true", "still building: X"), 3],
    ["N of N with only the partial marker", reply(head(3), "partial: true"), 3],
    ["N of N with only the still-building marker", reply(head(3), "still building: X"), 3],
    ["a zero expected count", reply(head(0, 0)), 0],
  ])("hard failure: %s", (_n, r, n) => {
    expect(classify(r, n).kind).toBe("hard");
  });
});

describe("untilComplete", () => {
  const seq = (...r: { text: string; isError?: boolean }[]) => { let i = 0; return async () => r[Math.min(i++, r.length - 1)]; };
  it("retries until complete", async () => {
    const replies = await untilComplete(seq(retry, retry, complete), 3, { gapMs: 1 });
    expect(replies).toHaveLength(3);
  });
  it("stops at the first hard failure; a later complete reply does not rescue the run", async () => {
    let calls = 0;
    const call = seq(retry, reply(head(1), "text failed for Big: boom", "partial: true", "still building: X"), complete);
    await expect(untilComplete(async () => (calls++, call()), 3, { gapMs: 1 })).rejects.toBeInstanceOf(HardFailure);
    expect(calls).toBe(2);
  });
  it("a complete reply that arrives after the deadline is a failure", async () => {
    const late = async () => { await new Promise((r) => setTimeout(r, 30)); return complete; };
    await expect(untilComplete(late, 3, { deadlineMs: 5, gapMs: 1 })).rejects.toThrow("deadline passed");
    await expect(untilComplete(async () => complete, 3, { deadlineMs: 5_000, gapMs: 1 })).resolves.toHaveLength(1);
  });
  it("search stopped at is a hard failure, not a retry", async () => {
    await expect(untilComplete(seq(reply(head(2), "partial: true", "still building: X", "search stopped at 10.0 s; layers not finished: Y"), complete), 3, { gapMs: 1 })).rejects.toThrow("match deadline hit");
  });
});
