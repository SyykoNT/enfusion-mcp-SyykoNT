export interface Frame {
  file: string;
  line: number;
  func: string;
}

export interface ScriptErrorGroup {
  kind: "vme" | "error";
  key: string;
  count: number;
  first: number;
  last: number;
  sessions: string[];
  reason?: string;
  className?: string;
  func?: string;
  frames: Frame[];
  message?: string;
  examples: string[];
  attribution?: Attribution;
  firstLine?: string;
  afterVerdict?: boolean;
  lateFrames?: Frame[];
}

export type Attribution = "own" | "other" | "unknown";
export interface ScriptErrorSummary {
  vme: number;
  errors: number;
  lines: number;
  groups: ScriptErrorGroup[];
}

export interface ParserOptions {
  kinds?: ("vme" | "error")[];
  frames?: number;
  since?: string;
  session?: string;
  attribute?: (frames: readonly Frame[]) => Attribution;
}

const TIME = /^(\d\d):(\d\d):(\d\d)\.(\d{3})/;
const HEADER = /^Log .* started at (\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)/;
const VME_START = /^\d\d:\d\d:\d\d\.\d{3}\s+SCRIPT\s+\(E\): Virtual Machine Exception$/;
export const SCRIPT_ERROR = /^\d\d:\d\d:\d\d\.\d{3}\s+SCRIPT\s+\(E\): (.+)$/;
const FRAME = /^(\S.*\.c):(\d+) Function (\S+)$/;
const DAY = 24 * 3600_000;
const REORDER_MS = 3600_000 + 60_000;

export function parseLogHeader(line: string): number | undefined {
  const m = HEADER.exec(line);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : undefined;
}

export function parseLogTime(header: number | undefined, line: string, prevMs?: number): number | undefined {
  const m = TIME.exec(line);
  if (!m) return undefined;
  const ref = prevMs ?? header;
  const d = new Date(ref ?? new Date(1970, 0, 1).getTime());
  const at = (days: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, +m[1], +m[2], +m[3], +m[4]).getTime();
  const t = at(0);
  if (ref === undefined) return t;
  return t < ref - REORDER_MS ? at(1) : t >= ref - REORDER_MS + DAY ? at(-1) : t;
}

export function formatLogTime(ms: number, withDate = false, sep = " "): string {
  const d = new Date(ms);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  const date = withDate ? `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}${sep}` : "";
  return `${date}${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

export const maskMessage = (msg: string) =>
  msg.replace(/\{[0-9A-Fa-f]{16}\}(?:[^'"\n]*?\.[A-Za-z]{1,8}\b)?/g, "<resource>").replace(/\b\d+(\.\d+)?\b/g, "<n>").trim();

interface Block {
  time: number;
  reason: string[];
  className?: string;
  func?: string;
  frames: Frame[];
  inReason: boolean;
  inStack: boolean;
  firstLine?: string;
  afterVerdict?: boolean;
}

export function scriptErrorParser(opts: ParserOptions = {}) {
  const kinds = new Set(opts.kinds ?? ["vme", "error"]);
  const maxFrames = opts.frames ?? 5;
  const groups = new Map<string, ScriptErrorGroup>();
  let header: number | undefined;
  let prev: number | undefined;
  let since: number | undefined;
  let cur: Block | undefined;
  let cutoff: { group: ReturnType<typeof groupOf>; frames: number } | undefined;
  let vme = 0;
  let errors = 0;
  let lines = 0;

  const add = (g: Omit<ScriptErrorGroup, "count" | "first" | "last" | "sessions" | "examples">, time: number, example?: string) => {
    let e = groups.get(g.key);
    if (!e) groups.set(g.key, (e = { ...g, count: 0, first: time, last: time, sessions: opts.session ? [opts.session] : [], examples: [] }));
    e.count++;
    e.last = time;
    if (example && e.examples.length < 3 && !e.examples.includes(example)) e.examples.push(example);
  };

  const groupOf = (b: Block, incomplete = false) => {
    const reason = b.reason.join(" ");
    const func = b.func?.replace(/#\d+$/, "");
    const top = b.frames[0];
    const attribution = incomplete ? "unknown" : opts.attribute?.(b.frames);
    const key = ["vme", b.reason[0] ?? "", b.className ?? "", func ?? "", top ? `${top.file.toLowerCase()}:${top.line}` : "", top?.func.replace(/#\d+$/, "") ?? ""].join("|");
    return { kind: "vme" as const, key: attribution ? `${key}|${attribution}|${!!b.afterVerdict}${incomplete ? "|open" : ""}` : key,
      reason, className: b.className, func, frames: b.frames.slice(0, maxFrames),
      ...(attribution && { attribution, firstLine: b.firstLine, afterVerdict: b.afterVerdict }) };
  };

  const finish = () => {
    const b = cur!;
    cur = undefined;
    vme++;
    if (cutoff) {
      add({ ...cutoff.group, lateFrames: b.frames.slice(cutoff.frames, cutoff.frames + maxFrames) }, b.time);
      cutoff = undefined;
    } else add(groupOf(b), b.time);
  };

  return {
    line(raw: string, afterVerdict = false): void {
      lines++;
      const l = raw.trimEnd();
      if (header === undefined && prev === undefined) header = parseLogHeader(l);
      const t = parseLogTime(header, l, prev);
      if (t !== undefined) {
        prev = t;
        if (opts.since && since === undefined) since = parseLogTime(undefined, `${opts.since.length === 5 ? opts.since + ":00" : opts.since}.000`, header ?? t);
      }

      if (cur) {
        if (cur.inStack) {
          const f = FRAME.exec(l);
          if (f) {
            cur.frames.push({ file: f[1], line: Number(f[2]), func: f[3] });
            return;
          }
          finish();
        } else if (t !== undefined) {
          finish();
        } else {
          let m: RegExpExecArray | null;
          if (l.startsWith("Reason:")) {
            cur.reason.push(l.slice(7).trim());
            cur.inReason = true;
          } else if ((m = /^Class:\s+'(.+)'$/.exec(l))) {
            cur.className = m[1];
            cur.inReason = false;
          } else if ((m = /^Function: '(.+)'$/.exec(l))) {
            cur.func = m[1];
            cur.inReason = false;
          } else if (l === "Stack trace:") {
            cur.inStack = true;
          } else if (cur.inReason && l.trim()) {
            cur.reason.push(l.trim());
          }
          return;
        }
      }

      if (t === undefined || (since !== undefined && t < since)) return;
      if (VME_START.test(l)) {
        if (kinds.has("vme")) cur = { time: t, reason: [], frames: [], inReason: false, inStack: false,
          ...(opts.attribute && { firstLine: l, afterVerdict }) };
        return;
      }
      const m = SCRIPT_ERROR.exec(l);
      if (!m || !kinds.has("error") || m[1].startsWith('@"') || m[1].startsWith("Can't compile")) return;
      errors++;
      const message = maskMessage(m[1]);
      add({ kind: "error", key: `error|${message}${opts.attribute ? `|${afterVerdict}` : ""}`, message, frames: [],
        ...(opts.attribute && { attribution: "unknown", firstLine: l, afterVerdict }) }, t, m[1].trim());
    },

    count(): Record<Attribution, number> {
      const counts = { own: 0, other: 0, unknown: 0 };
      for (const g of groups.values()) if (!g.afterVerdict) counts[g.attribution ?? "unknown"] += g.count;
      if (cur && !cur.afterVerdict) counts.unknown++;
      return counts;
    },

    hasOpenBlock(): boolean {
      return cur !== undefined;
    },

    markVerdict(): void {
      if (cur) cutoff = { group: groupOf(cur, true), frames: cur.frames.length };
    },

    summary(): ScriptErrorSummary {
      if (cur) finish();
      return { vme, errors, lines, groups: [...groups.values()].sort((a, b) => b.count - a.count) };
    },
  };
}

export async function parseScriptErrors(src: AsyncIterable<string> | Iterable<string>, opts: ParserOptions = {}): Promise<ScriptErrorSummary> {
  const p = scriptErrorParser(opts);
  for await (const l of src) p.line(l);
  return p.summary();
}

export function mergeSummaries(parts: ScriptErrorSummary[]): ScriptErrorSummary {
  const groups = new Map<string, ScriptErrorGroup>();
  for (const part of parts) {
    for (const g of part.groups) {
      const e = groups.get(g.key);
      if (!e) {
        groups.set(g.key, { ...g, sessions: [...g.sessions], examples: [...g.examples] });
        continue;
      }
      e.count += g.count;
      e.first = Math.min(e.first, g.first);
      e.last = Math.max(e.last, g.last);
      for (const s of g.sessions) if (!e.sessions.includes(s)) e.sessions.push(s);
      for (const x of g.examples) if (e.examples.length < 3 && !e.examples.includes(x)) e.examples.push(x);
    }
  }
  const sum = (k: "vme" | "errors" | "lines") => parts.reduce((n, p) => n + p[k], 0);
  return { vme: sum("vme"), errors: sum("errors"), lines: sum("lines"), groups: [...groups.values()].sort((a, b) => b.count - a.count) };
}
