import { expect, it, vi } from "vitest";
import { runReload } from "../../src/tools/wb-reload.js";
import { WorkbenchClient, WorkbenchError, type WorkbenchCallOptions } from "../../src/workbench/client.js";

const LIMIT = 1024 * 1024;
const HARD_END = 300_000;
const MARKER = "EMCP_Mark_0000000000000000";
const FOLDER = "logs_2026-11-29_14-42-14";
const markerLine = (name: string) => `00:00:00.000 NETWORK (E): Failed to call not existing Net API function '${name}'\n`;
const line = {
  start: "00:00:00.000 SCRIPT : Reloading game scripts",
  nested: "23:59:59.999 SCRIPT : SCRIPT : Reloading game scripts",
  took: "00:00:02.000 PROFILING : Reloading game scripts took: 2.75 ms",
  badTook: "00:00:02.000 PROFILING : Reloading game scripts took: .. ms",
  hugeTook: `00:00:02.000 PROFILING : Reloading game scripts took: ${"9".repeat(400)} ms`,
  failed: "00:00:02.000 SCRIPT (E): Can't compile Game",
  startup: "00:00:01.000 PROFILING : Compiling Game scripts took: 12 ms",
  fatal: "00:00:02.000 ENGINE (F): stopped",
  oneLetterFatal: "00:00:02.000 X (F): stopped",
  badHour: "24:00:00.000 SCRIPT : Reloading game scripts",
  badMinute: "00:60:00.000 SCRIPT : Reloading game scripts",
  badSecond: "00:00:60.000 ENGINE (F): stopped",
  badMillis: "00:00:00.1000 ENGINE (F): stopped",
  badClockNoise: "99:99:99.999 SCRIPT : unrelated message",
  embedded: "00:00:03.000 SCRIPT : interleaved 00:00:03.000 X (F): stopped",
  embeddedMulti: "00:00:03.000 SCRIPT : interleaved 00:00:03.000 WORLD EDITOR (F): stopped",
  quoted: '00:00:04.000 SCRIPT : log says "Reloading game scripts" and "(F)"',
  oversized: "x".repeat(LIMIT + 32),
};
const cuts = Object.entries({
  channel: "00:00:03.000 SCRIPT ",
  severity: "00:00:03.000 SCRIPT (E)",
  padded: "00:00:03.000 NETWORK   (E)",
}).flatMap(([cut, prefix]) => (["fatal", "failed", "start", "took"] as const)
  .map((inner) => [`cut-${cut}-${inner}` as const, prefix + line[inner]] as const));
type Kind = keyof typeof line | (typeof cuts)[number][0];
const records = new Map<string, string>([...Object.entries(line), ...cuts]);
type Answer = "bare" | "payload" | "rejected" | "compileFailed" | "lost" | "pending";
type Token = { kind: Kind | "marker"; end: number; size: number; complete: boolean };
type Chunk = { end: number; time: number };
const KINDS = [...records.keys()].filter((k) => k !== "oversized") as Kind[];
const ANSWERS: Answer[] = ["bare", "payload", "rejected", "compileFailed", "lost", "pending"];
const SEEDS = [0x64c980ef, 0x109fa42b];
const PER_SEED = 10_000;

function generator(seed: number) {
  let n = seed;
  return (limit: number) => {
    n = (Math.imul(n, 1664525) + 1013904223) >>> 0;
    return Math.floor((n / 0x100000000) * limit);
  };
}

function sequence(pick: ReturnType<typeof generator>) {
  const templates: Kind[][] = [
    [], ["nested"], ["start", "nested", "took"], ["start", "failed", "took"],
    ["took", "start", "took"], ["start", "took", "start", "failed"], ["start", "took", "fatal"],
  ];
  const randomRecords = () => Array.from({ length: pick(9) }, () => KINDS[pick(KINDS.length)]);
  const before = pick(3) === 0 ? randomRecords() : pick(2) ? [] : [...templates[pick(templates.length)]];
  const after = pick(3) === 0 ? randomRecords() : [...templates[pick(templates.length)]];
  const kinds = [...before, "marker" as const, ...after];
  if (pick(64) === 0) kinds.splice(pick(kinds.length + 1), 0, "oversized");
  const partial = pick(4) === 0;
  if (partial) kinds.push(KINDS[pick(KINDS.length)]);
  let end = 0;
  let initialSize = 0;
  const text: string[] = [];
  const tokens = kinds.map((kind, i): Token => {
    const complete = !partial || i !== kinds.length - 1;
    const bytes = kind === "marker" ? markerLine(MARKER) : records.get(kind)! + (complete ? "\n" : "");
    if (kind === "marker") initialSize = end;
    end += bytes.length;
    text.push(bytes);
    return { kind, end, size: bytes.length, complete };
  });
  const answer = ANSWERS[pick(ANSWERS.length)];
  const timing = pick(3);
  const cutoff = answer === "bare" && timing === 0 ? 30_001 : HARD_END;
  const tailTime = cutoff + pick(3) - 1;
  const answerAt = answer === "pending" ? Infinity : timing === 0 ? 1 : timing === 1 ? cutoff : cutoff + 1;
  const total = end;
  const oversized = tokens.find((t) => t.kind === "oversized");
  const first = oversized && pick(2) ? oversized.end - 2 : 1 + pick(total - 2);
  const second = first + 1 + pick(total - first - 1);
  const chunks = [{ end: first, time: 1 }, { end: second, time: tailTime }, { end: total, time: cutoff + 1 }];
  return { tokens, text: text.join(""), chunks, answer, answerAt, cutoff, initialSize };
}

type Sequence = ReturnType<typeof sequence>;

function expectedRow({ tokens, chunks, answer, answerAt, cutoff }: Sequence): string {
  const eligible = chunks.filter((c) => c.time <= cutoff);
  let open = false;
  let failed = false;
  let obscured = false;
  let marked = false;
  let counting = false;
  let firstRun: "open" | "ok" | "failed" | undefined;
  let damage = false;
  for (const { kind, end, size, complete } of tokens) {
    const start = end - size;
    if (eligible.some((c) => c.end > start + LIMIT && c.end < end)) {
      damage = obscured = true;
      open = failed = counting = false;
      continue;
    }
    if (!complete || !eligible.some((c) => c.end >= end)) break;
    switch (kind.startsWith("cut-") ? "interleaved" : kind) {
      case "marker":
        marked = true;
        damage ||= obscured;
        break;
      case "badTook": case "hugeTook": case "badHour": case "badMinute": case "badSecond":
      case "badMillis": case "embedded": case "embeddedMulti": case "interleaved":
        damage ||= marked;
        obscured = true;
        open = failed = counting = false;
        break;
      case "fatal": case "oneLetterFatal":
        if (marked) return "3";
        break;
      case "start": case "nested":
        if (open || failed || obscured) break;
        open = true;
        counting = marked && !firstRun;
        if (counting) firstRun = "open";
        break;
      case "took":
        if (open && counting) firstRun = "ok";
        open = failed = counting = obscured = false;
        break;
      case "failed":
        if (open) {
          if (counting) firstRun = "failed";
          open = counting = false;
          failed = true;
        }
        obscured = false;
        break;
    }
  }
  if (damage) return "6";
  if (answerAt > cutoff) return "10a";
  if (answer === "rejected") return "7";
  if (firstRun === "failed") return "8";
  if (answer === "compileFailed") return "7";
  if (firstRun === "ok") return "9";
  return firstRun === "open" ? "10" : "11";
}

const fs = vi.hoisted(() => ({ dir: vi.fn(), syncStat: vi.fn(), open: vi.fn(), stat: vi.fn() }));
vi.mock("node:fs", async (orig) => ({ ...await orig<object>(), readdirSync: fs.dir, statSync: fs.syncStat }));
vi.mock("node:fs/promises", async (orig) => ({ ...await orig<object>(), open: fs.open, stat: fs.stat }));

function actualRow(c: Sequence, client: WorkbenchClient) {
  let clock = 0;
  let marked = false;
  let writing = false;
  let delivered = false;
  let chunk = 0;
  let log: Buffer;
  let release: () => void;
  const stats = () => ({
    ino: 1n, birthtimeMs: 1n,
    size: writing ? log.length : marked ? c.initialSize + markerLine(MARKER).length : c.initialSize,
  });
  const handle = {
    stat: async () => stats(),
    close: async () => {},
    async read(buf: Buffer, offset: number, length: number, position: number) {
      if (!writing) return { bytesRead: log.copy(buf, offset, position, position + length) };
      const next = c.chunks[chunk++];
      if (!next || next.end <= position) throw new Error("Unexpected read");
      clock = next.time;
      if (!delivered && clock >= c.answerAt) {
        delivered = true;
        clock = c.answerAt;
        release();
        await new Promise<void>((resolve) => setImmediate(resolve));
        clock = next.time;
      }
      return { bytesRead: log.copy(buf, offset, position, Math.min(position + length, next.end)) };
    },
  };
  fs.dir.mockReturnValue([FOLDER]);
  fs.syncStat.mockImplementation(stats);
  fs.open.mockClear().mockResolvedValue(handle);
  fs.stat.mockImplementation(async () => stats());
  client.reloadProbe = {
    logsRoot: () => "/test",
    now: () => clock,
    sleep: async (ms) => { clock = Math.max(c.cutoff, clock + ms); },
    processes: async () => [],
    proc: async () => ({ state: "error" }),
  };
  client.rawCall = ((name: string, _params: object, options: WorkbenchCallOptions) => {
    options.onSend?.();
    if (name !== "ReloadScripts") {
      marked = true;
      log = Buffer.from(c.text.replace(MARKER, name));
      return Promise.reject(new WorkbenchError("Undefined API func", "API_ERROR"));
    }
    writing = true;
    return new Promise<unknown>((resolve, reject) => {
      release = () => {
        const errors = {
          bare: Object.assign(new WorkbenchError("Ok status with no payload", "API_ERROR"), { bareOk: true }),
          rejected: new WorkbenchError("Reload rejected", "API_ERROR"),
          compileFailed: new WorkbenchError("Compilation failed", "API_ERROR"),
          lost: new WorkbenchError("Connection reset", "PROTOCOL_ERROR"),
        };
        if (c.answer === "payload") resolve({});
        else if (c.answer !== "pending") reject(errors[c.answer]);
      };
    });
  }) as typeof client.rawCall;
  return runReload(client, undefined);
}

it("Y7: seeded log grammar and answer timings agree with the outcome table", async () => {
  const client = new WorkbenchClient("127.0.0.1", 5775);
  client.troubleNote = async () => "";
  client.blockingDialog = async () => undefined;
  client.probeMode = async () => "no_world";
  const coverage = new Set<string>();
  const cutCoverage = new Set<string>();
  const totals: Record<string, number> = {};
  const examples: Record<number, object> = {};
  for (const seed of SEEDS) {
    const pick = generator(seed);
    for (let i = 0; i < PER_SEED; i++) {
      const c = sequence(pick);
      const expected = expectedRow(c);
      const { row } = await actualRow(c, client);
      coverage.add(expected);
      for (const { kind, end, complete } of c.tokens) {
        if (complete && end > c.initialSize && kind.startsWith("cut-") && c.chunks.some((ch) => ch.time <= c.cutoff && ch.end >= end)) {
          cutCoverage.add(kind);
        }
      }
      if (row !== expected) {
        const key = `${expected} != ${row}`;
        totals[key] = (totals[key] ?? 0) + 1;
        const { text: _text, ...trace } = c;
        examples[seed] ??= { seed: `0x${seed.toString(16)}`, i, expected, row, ...trace };
      }
    }
  }
  expect([...coverage].sort()).toEqual(["10", "10a", "11", "3", "6", "7", "8", "9"]);
  expect(cutCoverage.size).toBe(12);
  expect(totals, JSON.stringify({ totals, examples }, null, 2)).toEqual({});
}, 30_000);
