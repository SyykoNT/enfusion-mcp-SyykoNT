import { closeSync, fstatSync, readdirSync, statSync, type BigIntStats } from "node:fs";
import { open, stat, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { LogPin } from "./own-log.js";

const CANDIDATES = 20;
const SEARCH_MS = 5_000;
const SEARCH_STEP_MS = 500;
const SEARCH_BYTES = 1024 * 1024;
const MAX_LOG_BYTES = 256 * 1024 * 1024;
const MAX_LINE_BYTES = 1024 * 1024;
const CHUNK_BYTES = 64 * 1024 * 1024;
const FOOTER_LINES = 10;

export interface Clocked {
  now: () => number;
  sleep: (ms: number) => Promise<unknown>;
}

export type RecordKind = "marker" | "start" | "okEnd" | "compileFailed" | "startupEnd" | "workbenchGameModule" | "gameModule" | "fatal" | "badTook" | "other";

export interface LogRecord {
  clock: number;
  kind: RecordKind;
}

const CLOCK = String.raw`(\d\d):(\d\d):(\d\d)\.(\d{3})`;
const CHANNEL = "[A-Z][A-Z0-9_]*(?: [A-Z][A-Z0-9_]*)*";
const RECORD = new RegExp(`^${CLOCK} +(${CHANNEL}) *(?:\\(([A-Z])\\))? *: ?(.*)$`);
const EMBEDDED = new RegExp(`${CLOCK} +${CHANNEL}\\b`);
const markerMessage = (name: string) => `Failed to call not existing Net API function '${name}'`;

export function parseRecord(line: string, marker: string): LogRecord | undefined {
  const m = RECORD.exec(line);
  if (!m) return undefined;
  const [, h, min, s, ms, channel, severity, rest] = m;
  if (+h > 23 || +min > 59 || +s > 59) return undefined;
  const message = channel === "SCRIPT" && !severity ? rest.replace(/^SCRIPT *: /, "") : rest;
  const took = channel === "PROFILING" ? /^(Reloading game|Compiling Game) scripts took:(?: (\d+(?:\.\d+)?) ms$)?/.exec(message) : null;
  const kind: RecordKind =
    severity === "F" ? "fatal"
    : channel === "NETWORK" && severity === "E" && message === markerMessage(marker) ? "marker"
    : channel === "SCRIPT" && !severity && message === "Reloading game scripts" ? "start"
    : channel === "SCRIPT" && severity === "E" && message.startsWith("Can't compile") ? "compileFailed"
    : channel === "SCRIPT" && !severity && /^Module: WorkbenchGame\b/.test(message) ? "workbenchGameModule"
    : channel === "SCRIPT" && !severity && /^Module: Game\b/.test(message) ? "gameModule"
    : took ? (!Number.isFinite(Number(took[2])) ? "badTook" : took[1] === "Reloading game" ? "okEnd" : "startupEnd")
    : "other";
  return { clock: ((+h * 60 + +min) * 60 + +s) * 1000 + +ms, kind };
}

export function engineMessage(line: string): string | undefined {
  const m = parseRecord(line, "") && RECORD.exec(line);
  return m && m[5] === "ENGINE" && !m[6] ? m[7] : undefined;
}

export function isDamaged(line: string, record: LogRecord | undefined, marker: string): boolean {
  if (record && record.kind !== "badTook" && !EMBEDDED.test(line.slice("00:00:00.000".length))) return false;
  return ["Reloading game scripts", "Can't compile", "scripts took:", "(F)", marker].some((k) => line.includes(k));
}

function splitter(start: number) {
  let partial: Buffer = Buffer.alloc(0);
  let offset = start;
  let skipping = false;
  return {
    push(chunk: Buffer, onLine: (line: string, at: number) => void): boolean {
      if (skipping) {
        const end = chunk.indexOf(10);
        skipping = end < 0;
        const dropped = skipping ? chunk.length : end + 1;
        offset += dropped;
        chunk = chunk.subarray(dropped);
      }
      const data = partial.length ? Buffer.concat([partial, chunk]) : chunk;
      let from = 0;
      for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, from)) {
        onLine(data.toString("utf-8", from, data[end - 1] === 13 ? end - 1 : end), offset + from);
        from = end + 1;
      }
      partial = Buffer.from(data.subarray(from));
      offset += from;
      if (partial.length <= MAX_LINE_BYTES) return false;
      offset += partial.length;
      partial = Buffer.alloc(0);
      return (skipping = true);
    },
  };
}

export interface Candidate {
  path: string;
  size: number;
  valid?: () => boolean;
  identity?: LogIdentity;
}

export type LogIdentity = Pick<BigIntStats, "dev" | "ino" | "birthtimeNs">;

export function sameLog(a: LogIdentity, b: LogIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}

export function pinnedCandidate(pin: LogPin): Candidate {
  const fd = pin.open();
  try {
    const identity = fstatSync(fd, { bigint: true });
    return { path: pin.file, size: Number(identity.size), identity, valid: () => {
      try {
        closeSync(pin.open());
        return true;
      } catch {
        return false;
      }
    } };
  } finally {
    closeSync(fd);
  }
}

export function logCandidates(logsRoot: string | undefined): Candidate[] {
  if (!logsRoot) return [];
  let names: string[];
  try {
    names = readdirSync(logsRoot).filter((n) => n.startsWith("logs_"));
  } catch {
    return [];
  }
  const found: Candidate[] = [];
  for (const name of names.sort().reverse().slice(0, CANDIDATES)) {
    const path = join(logsRoot, name, "console.log");
    try {
      found.push({ path, size: statSync(path).size });
    } catch {
    }
  }
  return found;
}

export interface Marked {
  path: string;
  handle: FileHandle;
  ino: bigint;
  birth: bigint;
  size: number;
  offset: number;
  valid?: () => boolean;
  identity: LogIdentity;
  pinIdentity?: LogIdentity;
}

export async function findMarker(candidates: Candidate[], marker: string, clock: Clocked): Promise<Marked | undefined> {
  const files = candidates.map((c) => ({ ...c, at: c.size, lines: splitter(c.size), handle: undefined as FileHandle | undefined, offset: undefined as number | undefined }));
  const end = clock.now() + SEARCH_MS;
  const expired = () => clock.now() > end;
  let hits: typeof files = [];
  try {
    for (;;) {
      for (const f of files) {
        if (expired()) return undefined;
        try {
          if (f.valid && !f.valid()) return undefined;
          f.handle ??= await open(f.path, "r");
          if (expired()) return undefined;
          const st = f.identity ? await f.handle.stat({ bigint: true }) : await f.handle.stat();
          if (f.identity && (!sameLog(f.identity, st as BigIntStats) || !st.isFile() || st.nlink !== 1n || Number(st.size) < f.at)) return undefined;
          const upTo = Math.min(Number(st.size), f.size + SEARCH_BYTES);
          if (expired()) return undefined;
          if (upTo <= f.at) continue;
          const buf = Buffer.alloc(upTo - f.at);
          if (expired()) return undefined;
          const { bytesRead } = await f.handle.read(buf, 0, buf.length, f.at);
          if (expired()) return undefined;
          f.at += bytesRead;
          f.lines.push(buf.subarray(0, bytesRead), (line, at) => {
            if (parseRecord(line, marker)?.kind === "marker") f.offset ??= at;
          });
        } catch {
          if (expired()) return undefined;
        }
      }
      hits = files.filter((f) => f.offset !== undefined);
      if (hits.length || clock.now() >= end) break;
      await clock.sleep(SEARCH_STEP_MS);
      if (expired()) return undefined;
    }
    if (hits.length !== 1 || expired()) return undefined;
    const [hit] = hits;
    const s = await hit.handle!.stat({ bigint: true }).catch((e: unknown) => {
      if (!expired()) throw e;
    });
    if (!s || expired()) return undefined;
    const found: Marked = { path: hit.path, handle: hit.handle!, ino: s.ino, birth: s.birthtimeMs, size: Number(s.size), offset: hit.offset!, valid: hit.valid, identity: s, pinIdentity: hit.identity };
    hit.handle = undefined;
    return found;
  } finally {
    await Promise.all(files.map((f) => f.handle?.close()));
  }
}

export async function sharedLog(logPath: string, ownerPid: number | undefined, processes: () => Promise<{ pid: number; created: number }[]>): Promise<string | undefined> {
  const m = /^logs_(\d{4})-(\d\d)-(\d\d)_(\d\d)-(\d\d)-(\d\d)/.exec(basename(dirname(logPath)));
  if (!m) return "the log folder name has no start time";
  const folder = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  const localSecond = (t: number) => {
    const d = new Date(t);
    return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds());
  };
  let list: { pid: number; created: number }[];
  try {
    list = await processes();
  } catch {
    return "could not list the running Workbenches";
  }
  const near = list.filter((p) => [0, 1000].includes(folder - localSecond(p.created)));
  const peer = ownerPid === undefined ? near[1] : near.find((p) => p.pid !== ownerPid);
  return peer ? `the log may be shared with Workbench PID ${peer.pid} (started in the same second or the second before)` : undefined;
}

export interface LoggedIssue {
  file: string;
  line: number;
  message: string;
}

export const ISSUE_CAP = 500;

export class ScriptIssues {
  errors: LoggedIssue[] = [];
  warnings: LoggedIssue[] = [];
  capped = { errors: false, warnings: false };
  private seen = new Map<string, "errors" | "warnings">();
  readonly all = new Map<string, { kind: "errors" | "warnings"; issue: LoggedIssue }>();

  add(text: string): void {
    const record = RECORD.exec(text);
    if (!record || record[5] !== "SCRIPT" || (record[6] !== "E" && record[6] !== "W")) return;
    const m = /^@"([^"]+?),(\d+)": (.+)$/.exec(record[7]);
    if (!m) return;
    this.put(record[6] === "E" ? "errors" : "warnings", { file: m[1], line: Number(m[2]), message: m[3].trim() });
  }

  put(kind: "errors" | "warnings", issue: LoggedIssue): void {
    const key = JSON.stringify([issue.file, issue.line, issue.message]);
    if (kind === "errors" || !this.all.has(key)) this.all.set(key, { kind, issue });
    const had = this.seen.get(key);
    if (had === "errors" || had === kind) return;
    if (this[kind].length >= ISSUE_CAP) {
      this.capped[kind] = true;
      return;
    }
    this.seen.set(key, kind);
    if (had) this.warnings = this.warnings.filter((w) => JSON.stringify([w.file, w.line, w.message]) !== key);
    this[kind].push(issue);
  }
}

export interface Compile {
  state: "none" | "good" | "failed" | "indeterminate";
  record?: number;
  tookMs?: number;
}

type RunState = "idle" | "open" | "failed" | "unknown";

export class ReloadLog {
  countFrom = 0;
  failure?: string;
  broken?: string;
  fatal?: string;
  counting?: { state: "open" | "ok" | "failed"; line?: string };
  header?: string;
  records: LogRecord[] = [];
  atMarker?: { run: RunState; compile: Compile; record: number; failure?: string };
  compile: Compile = { state: "none" };
  last: string[] = [];
  issues = new ScriptIssues();

  private pos = 0;
  private size: number;
  private lines = splitter(0);
  private run: RunState = "idle";
  private runCounts = false;
  private startupDone = false;

  constructor(
    private readonly file: Marked,
    private readonly marker: string,
    private readonly now: () => number,
    private readonly chunkBytes = CHUNK_BYTES
  ) {
    this.size = file.size;
    if (file.size > MAX_LOG_BYTES) this.failure = "log too large";
  }

  get path(): string {
    return this.file.path;
  }

  get identity(): LogIdentity {
    return this.file.identity;
  }

  pinnedSize(): number | undefined {
    try {
      if (!this.file.pinIdentity || !this.file.valid?.()) return;
      const st = fstatSync(this.file.handle.fd, { bigint: true });
      if (sameLog(this.file.pinIdentity, st) && Number(st.size) >= this.file.size) return Number(st.size);
    } catch {
    }
  }

  close(): Promise<void> {
    return this.file.handle.close().catch(() => {});
  }

  async poll(deadline: () => number): Promise<void> {
    if (this.file.size > MAX_LOG_BYTES) return;
    const unreadable = () => {
      if (this.now() <= deadline()) this.replaced();
    };
    try {
      if (this.file.valid && !this.file.valid()) return unreadable();
      const there = await stat(this.file.path, { bigint: true });
      if (there.ino !== this.file.ino || there.birthtimeMs !== this.file.birth || Number(there.size) < this.size ||
          (this.file.pinIdentity && !sameLog(this.file.pinIdentity, there))) return unreadable();
      const upTo = (this.size = Number(there.size));
      if (upTo <= this.pos) return;
      const buf = Buffer.alloc(Math.min(this.chunkBytes, upTo - this.pos));
      while (this.pos < upTo) {
        const { bytesRead } = await this.file.handle.read(buf, 0, Math.min(buf.length, upTo - this.pos), this.pos);
        if (!bytesRead) return unreadable();
        if (this.now() > deadline()) return;
        this.pos += bytesRead;
        if (this.lines.push(buf.subarray(0, bytesRead), (line, at) => this.line(line, at))) {
          this.damaged();
          this.fail("damaged log line (over 1 MB without an end)");
        }
      }
    } catch {
      unreadable();
    }
  }

  private damaged(): void {
    this.run = "unknown";
    this.compile = { state: "indeterminate" };
  }

  private fail(why: string): void {
    this.failure ??= why;
  }

  private replaced(): void {
    this.fail((this.broken = "log replaced or shortened"));
  }

  private line(line: string, at: number): void {
    if (this.header === undefined && line.startsWith("Log ")) this.header = line;
    const record = parseRecord(line, this.marker);
    const after = this.atMarker !== undefined;
    if (after) {
      this.last.push(line);
      if (this.last.length > FOOTER_LINES) this.last.shift();
    }
    if (isDamaged(line, record, this.marker)) {
      this.damaged();
      if (after) this.fail("damaged evidence line after the request marker");
      return;
    }
    if (record) this.records.push(record);
    if (at === this.file.offset) {
      if (record?.kind !== "marker") return this.replaced();
      this.atMarker = { run: this.run, compile: this.compile, record: this.records.length - 1, failure: this.failure };
      if (this.run === "unknown") this.fail("log state unknown at the request");
      return;
    }
    if (!this.atMarker && at > this.file.offset) this.replaced();
    if (!record) return;
    if (this.counting?.state === "open" && this.run === "open") this.issues.add(line);
    this.step(record, line, at);
  }

  private step(record: LogRecord, line: string, at: number): void {
    const index = this.records.length - 1;
    const counts = this.runCounts && this.counting?.state === "open";
    switch (record.kind) {
      case "fatal":
        if (this.atMarker) this.fatal ??= line;
        break;
      case "start":
        if (this.run !== "idle") break;
        this.run = "open";
        this.runCounts = this.atMarker !== undefined && at >= this.countFrom && !this.counting;
        if (this.runCounts) this.counting = { state: "open" };
        break;
      case "compileFailed":
        if (this.run === "open") {
          this.run = "failed";
          this.compile = { state: "failed" };
          if (counts) this.counting = { state: "failed", line };
        } else if (this.run === "unknown") {
          this.run = "idle";
        } else if (this.run === "idle") {
          this.compile = { state: "failed" };
        }
        break;
      case "okEnd":
        if (this.run === "open") {
          this.compile = { state: "good", record: index, tookMs: tookMs(line) };
          if (counts) this.counting = { state: "ok", line };
        }
        this.run = "idle";
        break;
      case "startupEnd":
        if (this.startupDone || this.run !== "idle") break;
        this.startupDone = true;
        if (this.compile.state === "none") this.compile = { state: "good", record: index, tookMs: tookMs(line) };
        break;
    }
  }
}

const tookMs = (line: string) => Number(/took: ([\d.]+) ms$/.exec(line)![1]);
