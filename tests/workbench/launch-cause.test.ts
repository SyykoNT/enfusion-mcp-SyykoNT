import { describe, expect, it, vi } from "vitest";
import { ANSWER_MS, answerInTime, dropLate, keptOther, causeOf, stillLoading, withCause } from "../../src/workbench/launch-cause.js";
import { steamInSession } from "../../src/utils/process.js";

const key = "HKCU\\Software\\Bohemia Interactive\\Arma Reforger Workbench\\Workbench";

describe("causeOf: one cause from the closed list for every launch failure text", () => {
  const cases: [string, string][] = [
    ["Refused: Steam is not running in this Windows session. Nothing was written or started.", "Steam not running"],
    ['Launch window "Workbench" (#32770): Could not initialize Steam platform. buttons: OK\nLaunch process tree (PID 9) ended and confirmed gone.', "Steam not running"],
    [`Refused: NET API off: NetAPI_Enabled in ${key} is 0. Turn it on in Workbench: File > Options > General > Net API. Nothing was written or started.`, "NET API off"],
    [`Refused: NET API values missing: ${key} has no NetAPI_Enabled value. Nothing was written or started.`, "NET API values missing"],
    [`Refused: NET API port mismatch: NetAPI_Port in ${key} is 5776, but this MCP uses port 5775. Nothing was written or started.`, "registry port differs"],
    ["14:01:02.123 RESOURCES (E): Game Addon '58D0FB3206B6F859' not found\nLaunch process tree (PID 9) ended and confirmed gone.", "game addon not found"],
    ["Addon '1234567890ABCDEF' not found\nLaunch process tree (PID 9) ended and confirmed gone.", "addon not found"],
    ["Error launching Workbench: addonsDirs must be existing absolute folders (not a drive root): X", "refused before start"],
    ['Launch window "Error" (#32770): Something failed buttons: OK, Cancel\nLaunch process tree (PID 9) ended and confirmed gone.', "modal dialog"],
    ["Workbench PID 9 has a dialog open, which blocks every NET API call:\n- \"Reload world\" (#32770)", "modal dialog"],
    ["**No answer: still loading.** Workbench (PID 9) did not connect within 90s.", "still loading"],
    ["Still loading: no answer within 100 s.", "still loading"],
    ["**No answer: exited.** Workbench (PID 9) exited 4s after launch, before its NET API answered (exit code unknown).", "process ended"],
    ["Workbench started, then ended: could not verify its private desktop (PID 9, creation time 1).", "process ended"],
    ["**No answer: handler compile error.** Workbench (PID 9) did not connect within 90s: the handler scripts did not load.", "handler compile error"],
    ["**No answer: handler compile error.** Workbench (PID 9) did not connect within 20s: the scripts do not compile, so the handler scripts did not load.", "scripts do not compile"],
    ["Cannot report it ready: handlers not loaded in the Workbench on port 5775: it answered \"Undefined API func\".", "handler compile error"],
    ["Refused: 2.0 GB of memory free, under the 4 GB a GUI Workbench needs. Nothing was written or started.", "refused before start"],
    ["Not starting Workbench: another wb_launch is starting a Workbench. Nothing was written or started.", "refused before start"],
    ["The launch record does not match Workbench PID 9. It was not reported ready and nothing was closed.", "run not confirmed"],
  ];
  it.each(cases)("%s", (text, label) => {
    expect(causeOf(text).label).toBe(label);
    expect(causeOf(text).next).toMatch(/\S/);
  });

  it("puts the cause and next step under the heading, so the first and last lines stay", () => {
    const reply = { isError: true, content: [{ type: "text" as const, text: "**Launch Failed**\n\nRefused: Steam is not running in this Windows session.\n\nLast line" }] };
    const text = withCause(reply).content[0].text;
    expect(text.split("\n")[0]).toBe("**Launch Failed**");
    expect(text.split("\n").at(-1)).toBe("Last line");
    expect(text).toContain("Cause: Steam not running. Next step: ");
    expect(text).toMatch(/^\*\*Launch Failed\*\*\n\nCause: [^\n]+\n\nRefused: /);
    const ok = { content: [{ type: "text" as const, text: "**Workbench Ready**" }] };
    expect(withCause(ok)).toBe(ok);
  });
});

describe("answerInTime: wb_launch answers before the client's request limit", () => {
  it("returns the result when it comes in time", async () => {
    expect(await answerInTime("a", async () => 1, 50)).toBe(1);
  });

  it("answers undefined at the limit; the next call with the same key waits on the same launch and gets its result", async () => {
    let starts = 0;
    let finish!: (v: string) => void;
    const start = () => (starts++, new Promise<string>((r) => (finish = r)));
    expect(await answerInTime("b", start, 10)).toBeUndefined();
    finish("ready");
    expect(await answerInTime("b", start, 10)).toBe("ready");
    expect(starts).toBe(1);
    expect(await answerInTime("b", async () => "again", 10)).toBe("again");
  });

  it("hands a late failure to the next call, not to nobody", async () => {
    let fail!: (e: Error) => void;
    expect(await answerInTime("c", () => new Promise<string>((_, no) => (fail = no)), 10)).toBeUndefined();
    fail(new Error("exited"));
    await expect(answerInTime("c", async () => "new", 10)).rejects.toThrow("exited");
  });

  it("a dropped launch is not handed to the next call", async () => {
    expect(await answerInTime("d", () => new Promise<string>(() => {}), 10)).toBeUndefined();
    dropLate("d");
    expect(await answerInTime("d", async () => "fresh", 10)).toBe("fresh");
  });

  it("keeps a late launch for its own client only", async () => {
    const a = {}, b = {};
    expect(await answerInTime("o", () => new Promise<string>(() => {}), 10, a)).toBeUndefined();
    expect(await answerInTime("o", async () => "b's own", 10, b)).toBe("b's own");
  });

  it("does not wait past 10 s on the dialog check", async () => {
    vi.useFakeTimers();
    try {
      const p = stillLoading({ blockingDialog: () => new Promise(() => {}) } as never);
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await p).note).toMatch(/Still loading/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("names a kept launch with other arguments and reuses one with the same", async () => {
    const o = {};
    let started = 0;
    expect(await answerInTime("k", () => (started++, new Promise<string>((r) => setTimeout(r, 30, "done"))), 5, o, "A")).toBeUndefined();
    expect([keptOther("k", "B", o), keptOther("k", "A", o)]).toEqual([true, false]);
    expect(await answerInTime("k", async () => (started++, "other"), 100, o, "A")).toBe("done");
    expect(started).toBe(1);
  });

  it("stays under 120 s", () => expect(ANSWER_MS).toBeLessThan(120_000));

  it("names a dialog that holds the start instead of saying still loading", async () => {
    const d = await stillLoading({ blockingDialog: async () => ({ text: "Workbench PID 9 has a dialog open, which blocks every NET API call", dialogs: [] }) });
    expect(d.outcome).toBe("not-ready");
    expect(causeOf(d.note).label).toBe("modal dialog");
    const s = await stillLoading({ blockingDialog: async () => undefined });
    expect(causeOf(s.note).label).toBe("still loading");
  });
});

describe("steamInSession", () => {
  it("reads the count of steam.exe in this session; an unreadable answer throws", async () => {
    expect(await steamInSession(async () => "1\r\n")).toBe(true);
    expect(await steamInSession(async () => "0")).toBe(false);
    await expect(steamInSession(async () => "")).rejects.toThrow();
  });
});
