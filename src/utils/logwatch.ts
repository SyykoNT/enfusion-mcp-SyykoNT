import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseScriptIssues } from "../workbench/cli.js";
import { formatLogTime, parseLogHeader, parseLogTime, scriptErrorParser } from "../workbench/script-errors.js";
import { isAlive as processAlive, newestDir, sleep } from "./process.js";
import { isContained, realPathOf } from "./safe-path.js";
import type { LogPin } from "../workbench/own-log.js";
import { sameLog, type LogIdentity } from "../workbench/reload-log.js";
import { lineByLine, REGEX_DEADLINE_MS, regexAll } from "./guarded-regex.js";

const MAX_READ = 8 * 1024 * 1024;
const MAX_LINE = 4000;

export const DEFAULT_FAIL_PATTERNS = [/\(F\):/, /Can't compile/, /Unable to start replication/, /Out of memory/, /Application hangs/];

export class LogCursor {
  private pos: number;
  private carry = Buffer.alloc(0);
  private pending = 0;
  private identity?: LogIdentity;
  clipped = false;
  ends: number[] = [];

  constructor(readonly file: string, from: "start" | "end" | number = "start", private readonly pin?: LogPin,
    private readonly opts?: { noRewind: true; identity?: LogIdentity }) {
    this.pos = from === "start" ? 0 : from === "end" ? this.size() : from;
    this.identity = opts?.identity;
  }

  private size(): number {
    if (!this.pin) return statSync(this.file).size;
    const fd = this.pin.open();
    try { return fstatSync(fd).size; } finally { closeSync(fd); }
  }

  get cursor(): number {
    return this.pos - (this.opts?.noRewind ? this.pending : this.carry.length);
  }

  get position(): number { return this.pos; }

  private checkedSize(fd: number): number {
    const st = fstatSync(fd, { bigint: true });
    const size = Number(st.size);
    if (size < this.pos || (this.identity && !sameLog(this.identity, st))) throw new Error("log replaced or shortened");
    this.identity ??= st;
    return size;
  }

  endOffset(): number {
    const fd = this.pin ? this.pin.open() : openSync(this.file, "r");
    try { return this.checkedSize(fd); }
    finally { closeSync(fd); }
  }

  read(endOffset?: number): string[] {
    this.clipped = false;
    const fd = this.pin ? this.pin.open() : openSync(this.file, "r");
    try {
      const actual = this.opts?.noRewind ? this.checkedSize(fd) : fstatSync(fd).size;
      if (this.opts?.noRewind && endOffset !== undefined && actual < endOffset) throw new Error("log replaced or shortened");
      const size = this.opts?.noRewind ? Math.min(actual, endOffset ?? actual) : actual;
      if (size < this.cursor) {
        this.pos = 0;
        this.carry = Buffer.alloc(0);
      }
      const len = Math.min(size - this.pos, MAX_READ);
      if (len <= 0) return [];
      const buf = Buffer.alloc(len);
      const got = readSync(fd, buf, 0, len, this.pos);
      if (this.opts?.noRewind && got !== len) throw new Error("log replaced or shortened");
      const at = this.pos - this.carry.length;
      this.pos += got;
      const discarded = this.pending > this.carry.length;
      const data = Buffer.concat([this.carry, buf]);
      const lf = data.lastIndexOf(10);
      this.ends = [];
      for (let k = data.indexOf(10); k >= 0 && k <= lf; k = data.indexOf(10, k + 1)) this.ends.push(at + k + 1);
      if (this.opts?.noRewind) {
        this.pending = lf < 0 ? this.pending + got : data.length - lf - 1;
        this.carry = Buffer.from(data.subarray(lf + 1, lf + 1 + MAX_LINE * 4 + 4));
      } else this.carry = Buffer.from(data.subarray(lf + 1));
      if (lf < 0) return [];
      this.clipped = discarded;
      return data
        .toString("utf8", 0, lf)
        .split("\n")
        .map((l) => {
          const line = l.endsWith("\r") ? l.slice(0, -1) : l;
          if (this.opts?.noRewind && line.length > MAX_LINE) this.clipped = true;
          return line.slice(0, MAX_LINE);
        });
    } finally {
      closeSync(fd);
    }
  }
}

function clock(file: string, pin?: LogPin) {
  let header: number | undefined;
  const fd = pin ? pin.open() : openSync(file, "r");
  try {
    const buf = Buffer.alloc(1024);
    const head = buf.toString("utf8", 0, readSync(fd, buf, 0, 1024, 0));
    for (const l of head.split(/\r?\n/).slice(0, 4)) header ??= parseLogHeader(l);
  } finally {
    closeSync(fd);
  }
  let prev: number | undefined;
  return (line: string): string | undefined => {
    prev = parseLogTime(header, line, prev) ?? prev;
    return prev === undefined ? undefined : formatLogTime(prev, header !== undefined, "T");
  };
}

export function parseHarnessLine(tag: string, line: string): Record<string, string> | null {
  const m = new RegExp(`\\[${tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]\\s+(\\w+)\\s*(.*)$`).exec(line);
  if (!m) return null;
  const row: Record<string, string> = { verb: m[1] };
  const rest = m[2].replace(/'$/, "").replace(/(\w+)=(<[^>]*>|\S+)/g, (_, k: string, v: string) => {
    row[k] = v;
    return "";
  });
  row.text = rest.replace(/\s+/g, " ").trim();
  return row;
}

export function isUnderRoots(path: string, roots: string[]): boolean {
  let target: string;
  try {
    target = realPathOf(path);
  } catch {
    return false;
  }
  return roots.some((r) => {
    try {
      return isContained(realPathOf(r), target);
    } catch {
      return false;
    }
  });
}

export interface LogSpec {
  dir: string;
  file?: "console" | "script" | "error";
  newerThan?: number;
}

export function resolveLogFile(spec: LogSpec): string | null {
  if (spec.dir.toLowerCase().endsWith(".log")) return existsSync(spec.dir) ? spec.dir : null;
  const name = `${spec.file ?? "console"}.log`;
  if (existsSync(join(spec.dir, name))) return join(spec.dir, name);
  const root = existsSync(join(spec.dir, "logs")) ? join(spec.dir, "logs") : spec.dir;
  const d = newestDir(root, spec.newerThan ?? 0);
  return d && existsSync(join(d, name)) ? join(d, name) : null;
}

export interface Hit {
  name: string;
  lineNo?: number;
  time?: string;
  line: string;
}

export interface WaitResult {
  status: "matched" | "failed" | "timeout" | "exited" | "no-log";
  file: string | null;
  matched: Hit[];
  fatal: Hit[];
  cursor: number;
  elapsedSec: number;
  linesRead: number;
}

export interface WaitOptions {
  pin?: LogPin;
  log: () => string | LogPin | null;
  patterns: { name: string; regex: RegExp }[];
  match?: "any" | "all";
  failPatterns?: RegExp[];
  from?: "start" | "end" | number;
  pid?: number;
  timeoutMs: number;
  pollMs?: number;
  isAlive?: (pid: number) => boolean;
  signal?: AbortSignal;
}

const SLICE_LINES = 65536;

export async function waitFor(o: WaitOptions): Promise<WaitResult> {
  const t0 = Date.now();
  const alive = o.isAlive ?? processAlive;
  const fail = o.failPatterns ?? DEFAULT_FAIL_PATTERNS;
  const matched = new Map<string, Hit>();
  const fatal: Hit[] = [];
  let pin = o.pin;
  let cur: LogCursor | undefined;
  let file: string | null = null;
  let time: ((l: string) => string | undefined) | undefined;
  let lineNo = 0;
  const done = (status: WaitResult["status"], at?: number): WaitResult => ({
    status, file, matched: [...matched.values()], fatal, cursor: at ?? cur?.cursor ?? 0, elapsedSec: (Date.now() - t0) / 1000, linesRead: lineNo,
  });

  for (let first = true; ; first = false) {
    if (o.signal?.aborted) return done("exited");
    const selected = !cur && o.log();
    if (selected) {
      file = typeof selected === "string" ? selected : selected.file;
      if (typeof selected !== "string") pin = selected;
      cur = new LogCursor(file, first ? (o.from ?? "end") : "start", pin);
      time = clock(file, pin);
    }
    if (cur) {
      let until = 0;
      for (let chunk = cur.read(); chunk.length; chunk = cur.read()) for (let s = 0; s < chunk.length; s += SLICE_LINES) {
        const lines = chunk.slice(s, s + SLICE_LINES);
        if (!s) until = Date.now() + REGEX_DEADLINE_MS;
        const failHits = fail.map((r) => lineByLine(r, lines, until));
        const hits = o.patterns.map((p) => lineByLine(p.regex, lines, until));
        for (const [i, line] of lines.entries()) {
          lineNo++;
          const t = time!(line);
          const f = fail.find((_, k) => failHits[k](i));
          if (f) {
            fatal.push({ name: f.source, lineNo, time: t, line });
            return done("failed", cur.ends[s + i]);
          }
          o.patterns.forEach((p, k) => { if (!matched.has(p.name) && hits[k](i)) matched.set(p.name, { name: p.name, lineNo, time: t, line }); });
          if (matched.size && (o.match !== "all" || matched.size === o.patterns.length)) return done("matched", cur.ends[s + i]);
        }
      }
    }
    if (o.pid !== undefined && !alive(o.pid)) return done("exited");
    if (Date.now() - t0 >= o.timeoutMs) return done(cur ? "timeout" : "no-log");
    const poll = o.pollMs ?? 500;
    await sleep(pin ? Math.min(poll, Math.max(0, t0 + o.timeoutMs - Date.now())) : poll);
  }
}

export interface ScanOptions {
  pin?: LogPin;
  file: string;
  from?: "start" | "end" | number;
  extract?: RegExp[];
  harnessTag?: string;
  assert?: { mustMatch?: RegExp[]; mustNotMatch?: RegExp[]; noScriptErrorsIn?: string[] };
  maxRows?: number;
}

export interface ScanResult {
  file: string;
  rows: Record<string, string>[];
  rowsTotal: number;
  counts: { E: number; W: number; F: number };
  assertions: { assert: string; pass: boolean; firstLine?: Hit }[];
  cursor: number;
  linesRead: number;
}

export function scan(o: ScanOptions): ScanResult {
  const cur = new LogCursor(o.file, o.from ?? "start", o.pin);
  const time = clock(o.file, o.pin);
  const maxRows = o.maxRows ?? 200;
  const rows: Record<string, string>[] = [];
  let rowsTotal = 0;
  const counts = { E: 0, W: 0, F: 0 };
  const must = (o.assert?.mustMatch ?? []).map((r) => ({ r, hit: undefined as Hit | undefined }));
  const mustNot = (o.assert?.mustNotMatch ?? []).map((r) => ({ r, hit: undefined as Hit | undefined }));
  const vme = scriptErrorParser({ kinds: ["vme"], frames: 1 });
  const compile: string[] = [];
  let lineNo = 0;
  const addRow = (row: Record<string, string>) => {
    rowsTotal++;
    if (rows.length < maxRows) rows.push(row);
  };

  const checks = [...must, ...mustNot];
  let cut = false;
  for (let chunk = cur.read(); chunk.length; chunk = cur.read()) for (let s = 0; s < chunk.length; s += SLICE_LINES) {
    const lines = chunk.slice(s, s + SLICE_LINES);
    const checkHits = checks.map((x) => regexAll(x.r, lines));
    const extracted = (o.extract ?? []).map((r) => regexAll(r, lines, true, undefined, maxRows - rows.length));
    for (const [i, line] of lines.entries()) {
      lineNo++;
      const t = time(line);
      const hit = (r: RegExp) => ({ name: r.source, lineNo, time: t, line });
      const cutHere = line.length >= MAX_LINE;
      cut ||= cutHere;
      const sev = /\((E|W|F)\)/.exec(line);
      if (sev) counts[sev[1] as "E" | "W" | "F"]++;
      vme.line(line);
      if (/SCRIPT\s+\(E\): @"/.test(line)) compile.push(line);
      checks.forEach((x, k) => { if (!x.hit && checkHits[k][i] && !(cutHere && k < must.length)) x.hit = hit(x.r); });
      for (const x of extracted) {
        for (const m of x[i].kept) addRow({ ...(m.groups ?? {}) } as Record<string, string>);
        rowsTotal += x[i].n - x[i].kept.length;
      }
      const h = o.harnessTag ? parseHarnessLine(o.harnessTag, line) : null;
      if (h) addRow(h);
    }
  }

  const groups = vme.summary().groups;
  const unread = cut ? { name: "cut", line: `a line longer than ${MAX_LINE} characters was cut, so this could not be established` } : undefined;
  const assertions: ScanResult["assertions"] = [
    ...must.map((x) => ({ assert: `mustMatch ${x.r.source}`, pass: !!x.hit, firstLine: x.hit ?? unread })),
    ...mustNot.map((x) => ({ assert: `mustNotMatch ${x.r.source}`, pass: !x.hit && !cut, firstLine: x.hit ?? unread })),
    ...(o.assert?.noScriptErrorsIn ?? []).map((dir) => {
      const issue = parseScriptIssues(compile.join("\n"), dir).find((i) => i.inAddon);
      const g = groups.find((x) => x.frames[0] && existsSync(join(dir, x.frames[0].file)));
      const firstLine = issue
        ? { name: "compile", line: `${issue.file}:${issue.line}: ${issue.message}` }
        : g
          ? { name: "vme", line: `${g.frames[0].file}:${g.frames[0].line} ${g.frames[0].func}: ${g.reason} (${g.count}x)` }
          : undefined;
      return { assert: `noScriptErrorsIn ${dir}`, pass: !firstLine, firstLine };
    }),
  ];
  return { file: o.file, rows, rowsTotal, counts, assertions, cursor: cur.cursor, linesRead: lineNo };
}

const CRASH_LINES = 40;
export const fenced = (t: string) => `\`\`\`\n${t.replace(/```/g, "'''")}\n\`\`\``;

export function runErrors(logDir: string): string {
  try {
    const parts: string[] = [];
    const log = join(logDir, "console.log");
    if (existsSync(log)) {
      const p = scriptErrorParser({ kinds: ["vme"] });
      const cur = new LogCursor(log);
      for (let lines = cur.read(); lines.length; lines = cur.read()) for (const l of lines) p.line(l);
      const { vme, groups } = p.summary();
      const g = groups[0];
      if (vme && g) {
        const body = [`Reason: ${g.reason}`, ...(g.className ? [`Class: ${g.className}`] : []), ...(g.func ? [`Function: ${g.func}`] : []), ...g.frames.map((f) => `${f.file}:${f.line} Function ${f.func}`)];
        parts.push(`**Script exceptions in this run: ${vme}** (the first is shown; log: ${log})\n${fenced(body.join("\n"))}`);
      }
    }
    const crash = join(logDir, "crash.log");
    if (existsSync(crash)) {
      const text = readFileSync(crash, "utf-8");
      const lines = text.split(/\r?\n/);
      const head = lines.slice(0, CRASH_LINES);
      const late = head.some((l) => /^Reason:/.test(l)) ? undefined : lines.slice(CRASH_LINES).find((l) => /^Reason:/.test(l));
      parts.push(`**crash.log** ${crash}\n${fenced([...head, ...(late ? ["...", late.slice(0, MAX_LINE)] : [])].join("\n"))}`);
    }
    return parts.join("\n\n");
  } catch {
    return "";
  }
}
