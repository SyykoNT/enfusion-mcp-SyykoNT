import { describe, it, expect, afterEach, vi } from "vitest";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReloadLog, findMarker, isDamaged, logCandidates, parseRecord, sharedLog } from "../../src/workbench/reload-log.js";
import { CANT, FATAL, HEADER, INTERLEAVED, MARK, RUN, START1, START2, TOOK } from "../tools/reload-harness.js";

const NAME = "EMCP_Mark_0123456789abcdef";
const STARTUP = "14:42:22.073   PROFILING    : Compiling Game scripts took: 1539.315700 ms";
const text = (lines: string[]) => lines.map((l) => `${l}\r\n`).join("");
const logs: ReloadLog[] = [];
afterEach(async () => {
  for (const l of logs.splice(0)) await l.close();
});

async function marked(before: string[] = [], chunk?: number) {
  const root = mkdtempSync(join(tmpdir(), "emcp-log-"));
  const dir = join(root, "logs_2026-11-29_14-42-14");
  mkdirSync(dir);
  const file = join(dir, "console.log");
  writeFileSync(file, text([...HEADER, ...before]));
  const candidates = logCandidates(root);
  appendFileSync(file, text([MARK(NAME)]));
  const clock = { t: 0 };
  const hit = await findMarker(candidates, NAME, { now: () => clock.t, sleep: async (ms) => void (clock.t += ms) });
  const log = new ReloadLog(hit!, NAME, () => clock.t++, chunk);
  logs.push(log);
  return { log, hit: hit!, file, clock, add: (lines: string[]) => appendFileSync(file, text(lines)), read: (deadline = Infinity) => log.poll(() => deadline) };
}

describe("records", () => {
  it.each([
    [START1, "start"],
    [START2, "start"],
    [TOOK, "okEnd"],
    [CANT, "compileFailed"],
    [STARTUP, "startupEnd"],
    [FATAL, "fatal"],
    [MARK(NAME), "marker"],
    ['14:45:00.000 SCRIPT       : log says "Reloading game scripts"', "other"],
    ['14:45:00.000 SCRIPT    (E): warning about "Can\'t compile"', "other"],
  ])("%s is %s", (line, kind) => {
    expect(parseRecord(line, NAME)?.kind).toBe(kind);
    expect(isDamaged(line, parseRecord(line, NAME), NAME)).toBe(false);
  });

  it.each([
    "14:45:04.345  PROFILING    : Reloading game scripts took: .. ms",
    "14:45:04.345  PROFILING    : Compiling Game scripts took: 1.2.3 ms",
    `14:45:04.345  PROFILING    : Reloading game scripts took: ${"9".repeat(400)} ms`,
  ])("X3: %s is not a close and is damaged", (line) => {
    expect(["okEnd", "startupEnd"]).not.toContain(parseRecord(line, NAME)?.kind);
    expect(isDamaged(line, parseRecord(line, NAME), NAME)).toBe(true);
  });

  it.each([INTERLEAVED, "autosaves14:42:29.118 NETWORK   (E): x scripts took: 1", `junk ${NAME}`, "   (F) stack"])("%s is damaged", (line) => {
    expect(isDamaged(line, parseRecord(line, NAME), NAME)).toBe(true);
  });

  it("a continuation line with nothing that matters is not damage", () => {
    expect(isDamaged("    at Foo.Bar()", undefined, NAME)).toBe(false);
  });
});

describe("reader", () => {
  it("keeps the header, the compile at the marker and the latest one after it", async () => {
    const m = await marked([STARTUP]);
    m.add([...RUN, START1, CANT, TOOK]);
    await m.read();
    expect(m.log.header).toBe(HEADER[1]);
    expect(m.log.atMarker?.compile).toMatchObject({ state: "good", tookMs: 1539.3157 });
    expect(m.log.counting).toEqual({ state: "ok", line: TOOK });
    expect(m.log.compile.state).toBe("failed");
    expect(m.log.records[m.log.atMarker!.record].kind).toBe("marker");
  });

  it("a failed startup compile stays the last compile through the startup took line", async () => {
    const m = await marked([CANT, STARTUP]);
    await m.read();
    expect(m.log.atMarker?.compile.state).toBe("failed");
  });

  it("a damaged line leaves the last compile unknown until a clean run closes", async () => {
    const damaged = await marked([STARTUP, INTERLEAVED, TOOK]);
    await damaged.read();
    expect(damaged.log.atMarker?.compile.state).toBe("indeterminate");
    const cleared = await marked([STARTUP, INTERLEAVED, TOOK, ...RUN]);
    await cleared.read();
    expect(cleared.log.atMarker?.compile.state).toBe("good");
  });

  it("a run open at the marker is reported open there", async () => {
    const m = await marked([START1]);
    await m.read();
    expect(m.log.atMarker?.run).toBe("open");
  });

  it("reads across small chunks, finding a fatal record in a later one", async () => {
    const m = await marked([], 16);
    m.add([...RUN, FATAL]);
    await m.read();
    expect(m.log.fatal).toBe(FATAL);
    expect(m.log.counting?.state).toBe("ok");
  });

  it("drops a read that completes after the deadline, and everything behind it", async () => {
    const m = await marked([], 4096);
    m.add(RUN);
    await m.read();
    m.add([START1, CANT, TOOK]);
    m.clock.t = 10;
    await m.read(5);
    expect(m.log.counting).toEqual({ state: "ok", line: TOOK });
    expect(m.log.compile.state).toBe("good");
  });

  it("two chunks with the deadline between them: only the first counts", async () => {
    const m = await marked([], 4096);
    const filler = Array.from({ length: 80 }, () => "14:45:00.000 DEFAULT      : filler filler filler filler");
    m.add([...RUN, ...filler, START1, CANT, TOOK]);
    await m.read(0);
    expect(m.log.counting?.state).toBe("ok");
    expect(m.log.compile.state).toBe("good");
  });

  it("a line over 1 MB without an end is a damaged log line", async () => {
    const m = await marked();
    appendFileSync(m.file, "x".repeat(1024 * 1024 + 1));
    await m.read();
    expect(m.log.failure).toMatch(/damaged log line/);
  });

  it("X5: drops an oversize partial line through its newline and reads on", async () => {
    const m = await marked([], 512 * 1024);
    appendFileSync(m.file, `${"x".repeat(1_700_000)}\r\n${FATAL}\r\n`);
    await m.read();
    expect(m.log.failure).toMatch(/damaged log line/);
    expect(m.log.fatal).toBe(FATAL);
    expect(m.log.compile.state).toBe("indeterminate");
  });

  it("X5: the line is also dropped when its newline comes in a later poll", async () => {
    const m = await marked();
    appendFileSync(m.file, "x".repeat(1024 * 1024 + 1));
    await m.read();
    appendFileSync(m.file, `xxx\r\n${FATAL}\r\n`);
    await m.read();
    expect(m.log.fatal).toBe(FATAL);
  });

  it.each([
    ["a replaced or shortened log", async (m: Awaited<ReturnType<typeof marked>>) => writeFileSync(m.file, "")],
    ["a read error", async (m: Awaited<ReturnType<typeof marked>>) => {
      m.add(RUN);
      vi.spyOn(m.hit.handle, "read").mockRejectedValue(new Error("EIO"));
    }],
    ["a read of zero bytes", async (m: Awaited<ReturnType<typeof marked>>) => {
      m.add(RUN);
      vi.spyOn(m.hit.handle, "read").mockResolvedValue({ bytesRead: 0 } as never);
    }],
  ])("X8: %s counts only when seen by the deadline", async (_n, break_) => {
    for (const [deadline, failure] of [[5, undefined], [1_000, "log replaced or shortened"]] as const) {
      const m = await marked();
      await break_(m);
      m.clock.t = 10;
      await m.read(deadline);
      expect(m.log.failure).toBe(failure);
    }
  });

  it("a partial line is joined with its end", async () => {
    const m = await marked();
    appendFileSync(m.file, START1.slice(0, 20));
    await m.read();
    appendFileSync(m.file, `${START1.slice(20)}\r\n`);
    await m.read();
    expect(m.log.counting?.state).toBe("open");
  });

  it("content changed at the marker offset is a replaced log", async () => {
    const m = await marked();
    const log = new ReloadLog({ ...m.hit, offset: m.hit.offset - 1 }, NAME, () => 0);
    await log.poll(() => Infinity);
    expect(log.failure).toBe("log replaced or shortened");
  });

  it("a log over 256 MB when found is too large", async () => {
    const m = await marked();
    const big = new ReloadLog({ ...m.hit, size: 256 * 1024 * 1024 + 1 }, NAME, () => 0);
    await big.poll(() => Infinity);
    expect(big.failure).toBe("log too large");
  });
});

describe("shared log", () => {
  const second = new Date(2026, 10, 29, 14, 42, 14).getTime();
  const log = join("x", "logs_2026-11-29_14-42-14", "console.log");
  const list = (...c: [number, number][]) => async () => c.map(([pid, created]) => ({ pid, created }));

  it("X1: takes the folder's second and the one before, floored", async () => {
    await expect(sharedLog(log, 1, list([1, second], [2, second + 999]))).resolves.toContain("PID 2");
    await expect(sharedLog(log, 1, list([1, second], [2, second - 1000]))).resolves.toContain("PID 2");
    await expect(sharedLog(log, 1, list([1, second], [2, second - 1001], [3, second + 1000]))).resolves.toBeUndefined();
  });

  it("X1: the V0 timing, from either side", async () => {
    const v0 = join("x", "logs_2026-11-29_14-42-13", "console.log");
    const w3: [number, number] = [3, new Date(2026, 10, 29, 14, 42, 12, 990).getTime()];
    const w4: [number, number] = [4, new Date(2026, 10, 29, 14, 42, 13, 260).getTime()];
    await expect(sharedLog(v0, 4, list(w3, w4))).resolves.toContain("PID 3");
    await expect(sharedLog(v0, 3, list(w3, w4))).resolves.toContain("PID 4");
    await expect(sharedLog(v0, undefined, list(w3, w4))).resolves.toContain("shared");
  });

  it("X1: compares local calendar fields in a repeated hour", async () => {
    const tz = process.env.TZ;
    process.env.TZ = "America/New_York";
    try {
      const repeated = join("x", "logs_2026-11-01_01-30-00", "console.log");
      const second01 = Date.parse("2026-11-01T01:30:00-05:00");
      expect(new Date(second01).getHours()).toBe(1);
      await expect(sharedLog(repeated, 1, list([2, second01]))).resolves.toContain("PID 2");
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  });

  it("with no known owner, one match is not a peer and two are", async () => {
    await expect(sharedLog(log, undefined, list([2, second]))).resolves.toBeUndefined();
    await expect(sharedLog(log, undefined, list([2, second], [3, second]))).resolves.toContain("PID 3");
  });
});
