import { linkSync, mkdtempSync, openSync, renameSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { LogCursor, scan, waitFor } from "../../src/utils/logwatch.js";
import { pinLog } from "../../src/workbench/own-log.js";

it.each([true, false])("reads the last sleep interval (pinned: %s)", async pinned => {
  const dir = mkdtempSync(join(tmpdir(), "last-poll-"));
  vi.useFakeTimers();
  try {
    const file = join(dir, "console.log");
    writeFileSync(file, "");
    const result = waitFor({ log: () => file, pin: pinned ? pinLog(dir, "console", () => true) : undefined,
      patterns: [{ name: "ready", regex: /ready/ }], pollMs: 500, timeoutMs: 750 });
    await vi.advanceTimersByTimeAsync(700);
    writeFileSync(file, "ready\n");
    await vi.advanceTimersByTimeAsync(300);
    expect(await result).toMatchObject({ status: "matched", elapsedSec: pinned ? 0.75 : 1, matched: [{ line: "ready" }] });
  } finally { vi.useRealTimers(); rmSync(dir, { recursive: true, force: true }); }
});

it("refuses a replacement before the header and on a cursor reopen", () => {
  const folder = mkdtempSync(join(tmpdir(), "log-pin-"));
  try {
    const file = join(folder, "console.log");
    writeFileSync(file, "own\n");
    const pin = pinLog(folder, "console", () => true)!;
    const cursor = new LogCursor(file, "start", pin);
    expect(cursor.read()).toEqual(["own"]);
    renameSync(file, join(folder, "saved.log"));
    writeFileSync(file, "other\n");
    expect(() => scan({ file, pin })).toThrow("replaced");
    expect(() => cursor.read()).toThrow("replaced");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

it("reads the header from the pinned handle", () => {
  const dir = mkdtempSync(join(tmpdir(), "log-clock-"));
  try {
    const file = join(dir, "console.log"), selected = join(dir, "pinned.log");
    writeFileSync(file, "Log foreign started at 2020-01-01 10:00:00\n");
    writeFileSync(selected, "Log own started at 2026-12-01 10:00:00\n10:00:01.000 own marker\n");
    const r = scan({ file, pin: { file, open: () => openSync(selected, "r") }, assert: { mustMatch: [/own marker/] } });
    expect(r.assertions[0].firstLine?.time).toBe("2026-12-01T10:00:01.000");
    linkSync(file, join(dir, "second.log"));
    expect(() => pinLog(dir, "console", () => true)).toThrow("replaced");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
