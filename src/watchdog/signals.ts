import { dirname, resolve } from "node:path";
import type { AuthMode } from "../config.js";

export type LogEventKind = "reloadStart" | "reloadEnd" | "appHangs" | "shutdown";
export interface LogEvent {
  kind: LogEventKind;
  at: number;
  line: string;
}

export interface LogCarry {
  partial: string;
  day: number;
  last: number;
}

const DAY = 86_400_000;
const midnight = (ms: number) => new Date(ms).setHours(0, 0, 0, 0);

export const newCarry = (startMs: number): LogCarry => ({ partial: "", day: midnight(startMs), last: startMs });

const PATTERNS: [LogEventKind, RegExp][] = [
  ["reloadEnd", /Reloading game scripts took:/],
  ["reloadStart", /Reloading game scripts\s*$/],
  ["appHangs", /Application hangs \(generated dump and waiting\)/],
  ["shutdown", /ResourceDB: saving cache/],
];

export function parseLogChunk(text: string, carry: LogCarry): { events: LogEvent[]; lines: string[]; lastAt?: number; carry: LogCarry } {
  const all = (carry.partial + text).split(/\r?\n/);
  const partial = all.pop() ?? "";
  let { day, last } = carry;
  let lastAt: number | undefined;
  const events: LogEvent[] = [];
  const lines = all.filter((l) => l.trim());
  for (const line of lines) {
    const m = line.match(/^(\d\d):(\d\d):(\d\d)\.(\d{3})/);
    if (!m) continue;
    let at = day + ((+m[1] * 60 + +m[2]) * 60 + +m[3]) * 1000 + +m[4];
    if (at < last - DAY / 2) {
      day += DAY;
      at += DAY;
    }
    last = lastAt = at;
    const hit = PATTERNS.find(([, re]) => re.test(line));
    if (hit) events.push({ kind: hit[0], at, line });
  }
  return { events, lines, lastAt, carry: { partial, day, last } };
}

export function parseCrashLog(text: string): { reason?: string; file?: string; line?: number; assert: boolean } {
  const block = text.split(/^-{20,}\s*$/m).pop() ?? "";
  const field = (k: string) => block.match(new RegExp(`^${k}:\\s*(.+?)\\s*$`, "m"))?.[1];
  const line = field("Line");
  return { reason: field("Reason"), file: field("File"), line: line ? Number(line) : undefined, assert: /Assertion failed/.test(block) };
}

export function loadedProjects(consoleHead: string, readGproj: (path: string) => string | undefined): string[] {
  const target = consoleHead.match(/CLI Params:.*?-gproj\s+"?(.+?\.gproj)"?(?=\s|$)/i)?.[1];
  if (!target) return [];
  const byGuid = new Map<string, string>();
  for (const m of consoleHead.matchAll(/gproj: '([^']+)' guid: '([0-9A-Fa-f]{16})'/g)) byGuid.set(m[2].toUpperCase(), resolve(m[1]));
  const seen = new Map<string, string>();
  const queue = [resolve(target)];
  while (queue.length) {
    const path = queue.shift()!;
    if (seen.has(path.toLowerCase())) continue;
    seen.set(path.toLowerCase(), path);
    const deps = readGproj(path)?.match(/Dependencies\s*\{([^}]*)\}/)?.[1] ?? "";
    for (const g of deps.matchAll(/"([0-9A-Fa-f]{16})"/g)) {
      const p = byGuid.get(g[1].toUpperCase());
      if (p) queue.push(p);
    }
  }
  return [...seen.values()].map((p) => dirname(p));
}

export const likelyTrigger = (files: { path: string; mtimeMs: number }[], reloadAt: number) =>
  files.filter((f) => f.mtimeMs >= reloadAt - 5000 && f.mtimeMs <= reloadAt + 1000).map((f) => f.path);

export const LEAK_TEXT = "Resources are leaking! Check log!";

export interface WinInfo {
  hwnd: number;
  cls: string;
  text: string;
  visible?: boolean;
  hung?: boolean;
  unread?: boolean;
  ownerUnread?: boolean;
  foreignChildren?: number;
  foreign?: number;
  children?: WinInfo[];
  owner?: number | null;
  ownerEnabled?: boolean | null;
  enabled?: boolean;
  threadId?: number | null;
  exStyle?: number | null;
  buttons?: string[];
  namesTruncated?: boolean;
}

const DIALOG_TITLES = ["Opening world", "Script Authorization Required"];
const VALIDATING = "Validating ";

export const isUnreadWin = (w: WinInfo) => w.unread === true;
export const isUnsure = (w: WinInfo) => isUnreadWin(w) || w.ownerUnread === true;

export function isDialog(w: WinInfo): boolean {
  return !isUnreadWin(w) && !!w.visible && ((!w.ownerUnread && !!w.owner && w.ownerEnabled === false && w.enabled !== false) || w.cls === "#32770" || DIALOG_TITLES.includes(w.text) || w.text.startsWith(VALIDATING));
}

export type DialogKind = "leak_assert" | "script_authorization" | "open_world_prompt" | "obsolete_world" | "save_as" | "other";

export function dialogKind(w: WinInfo): DialogKind {
  if (leakAssertButton(w)) return "leak_assert";
  if (w.text === "Script Authorization Required") return "script_authorization";
  if (w.text === "Opening world") return "open_world_prompt";
  if (/obsolete/i.test(dialogText(w))) return "obsolete_world";
  if (w.text.startsWith("Save world as")) return "save_as";
  return "other";
}

export const dialogText = (w: WinInfo) => (w.children ?? []).map((c) => c.text).filter(Boolean).join(" | ").slice(0, 300);

export type DialogProbe = { pid: number; dialogs: WinInfo[]; unread?: number[] } | { pid: number; unavailable: string };

export function formatDialogs(list: DialogProbe[]): string {
  const lines: string[] = [];
  let open = false;
  for (const p of list) {
    if ("unavailable" in p) lines.push(`Workbench PID ${p.pid} (dialog check unavailable: ${p.unavailable})`);
    else if (!p.dialogs.length) lines.push(`No dialog was found in Workbench PID ${p.pid}; it may be loading, compiling, hung, or showing a dialog this check cannot see.`);
    else {
      open = true;
      lines.push(`Workbench PID ${p.pid} has a dialog open, which blocks every NET API call:`);
      for (const w of p.dialogs) {
        const native = (w.children ?? []).filter((c) => c.cls === "Button" && c.text).map((c) => c.text);
        const buttons = w.buttons?.some(Boolean) ? w.buttons.filter(Boolean) : native;
        const text = (w.children ?? []).filter((c) => c.cls !== "Button" || w.buttons?.some(Boolean)).map((c) => c.text).filter(Boolean).join(" | ").slice(0, 300);
        lines.push(`- "${w.text}" (${w.cls})${text ? `: "${text}"` : ""}${buttons.length ? ` buttons: ${buttons.join(", ")}` : ""} [${dialogKind(w)}]`);
      }
    }
  }
  for (const p of list) if ("dialogs" in p && p.unread?.length) lines.push(`${p.unread.length} window(s) of Workbench PID ${p.pid} could not be read as its own; they may be dialogs.`);
  if (open) lines.push("The call may still run once the dialog is closed. Check the state before repeating it.");
  return lines.join("\n");
}

export function leakAssertButton(win: WinInfo): number | undefined {
  if (win.cls !== "#32770" || !win.visible) return undefined;
  const kids = win.children ?? [];
  if (!kids.some((c) => c.text.includes(LEAK_TEXT))) return undefined;
  return kids.find((c) => c.cls === "Button" && c.text === "&Ignore")?.hwnd;
}

export function portOwner(netstat: string, port: number): number | undefined {
  const m = netstat.match(new RegExp(`^[ \\t]*TCP[ \\t]+\\S+:${port}[ \\t]+(?:0\\.0\\.0\\.0:0|\\[::\\]:0|\\*:\\*)[ \\t]+[^\\r\\n]*?(\\d+)[ \\t]*$`, "m"));
  return m ? Number(m[1]) : undefined;
}

export type UnsavedWorld = { state: "unsaved"; world: string } | { state: "clean" } | { state: "unknown" };

const UNSAVED_TITLE = /^World Editor - (.+)\*$/;

export function unsavedWorld(wins: { text: string }[]): UnsavedWorld {
  if (wins.length === 0) return { state: "unknown" };
  for (const w of wins) {
    const m = UNSAVED_TITLE.exec(w.text);
    if (m) return { state: "unsaved", world: m[1] };
  }
  return { state: "clean" };
}

export type WatchStateName = "unknown" | "ok" | "busy" | "blocked_dialog" | "not_responding" | "stalled" | "exited" | "crashed";
export type Dismiss = "owned" | "watched" | "never";

export interface Signals {
  now: number;
  alive: boolean;
  dialog?: { hwnd: number; kind: "leak_assert" | "script_authorization" | "other"; since: number; button?: number };
  hungSince?: number;
  hangAt?: number;
  crash?: { at: number; reason?: string; assert: boolean };
  dumpAt?: number;
  reloadOpenSince?: number;
  lastLogAt?: number;
  shutdownSeen?: boolean;
  clicked?: number;
}

export interface Ctx {
  owned: boolean;
  dismiss: Dismiss;
}

export type Action = { type: "click"; hwnd: number; button: number };

export function decide(s: Signals, ctx: Ctx): { state: WatchStateName; kind?: string; actions: Action[] } {
  if (!s.alive) {
    const fresh = (t?: number) => t !== undefined && t >= (s.lastLogAt ?? 0) - 2000;
    const died = !s.shutdownSeen && (fresh(s.crash?.at) || fresh(s.dumpAt));
    return { state: died ? "crashed" : "exited", kind: died ? s.crash?.reason : undefined, actions: [] };
  }
  const actions: Action[] = [];
  const d = s.dialog;
  const mayClick = ctx.dismiss === "watched" || (ctx.dismiss === "owned" && ctx.owned);
  if (d?.kind === "leak_assert" && d.button && s.now - d.since >= 5000 && s.clicked !== d.hwnd && mayClick) {
    actions.push({ type: "click", hwnd: d.hwnd, button: d.button });
  }
  const crashBlocks = !!s.crash?.assert && s.crash.at >= (s.lastLogAt ?? 0) - 2000;
  if ((d && s.now - d.since >= 10_000) || crashBlocks) {
    const leak = d?.kind === "leak_assert" || (!d && !!s.crash?.reason?.includes("Resources are leaking"));
    return { state: "blocked_dialog", kind: leak ? "leak_assert" : d?.kind === "script_authorization" ? "script_authorization" : "other", actions };
  }
  let state: WatchStateName = "ok";
  if ((s.hungSince !== undefined && s.now - s.hungSince >= 60_000) || (s.hangAt !== undefined && s.hangAt >= (s.lastLogAt ?? 0))) {
    state = "not_responding";
  } else if (s.reloadOpenSince !== undefined && !d && s.now - (s.lastLogAt ?? s.reloadOpenSince) >= 600_000) {
    state = "stalled";
  } else if (s.reloadOpenSince !== undefined) {
    state = "busy";
  }
  return { state, actions };
}

export interface AuthDialog {
  script: string;
  line: number;
  method: string;
}

export function parseAuthDialog(text: string): AuthDialog | undefined {
  const m = text.trim().match(/^Allow script '(.+):(\d+)'\s+to access potentially dangerous\s+method '([\w.]+)'\?$/);
  return m ? { script: m[1], line: Number(m[2]), method: m[3] } : undefined;
}

export const authText = (w: WinInfo) => (w.children ?? []).filter((c) => c.cls === "Text").map((c) => c.text).join("\n");

export const parseAuthWindow = (w: WinInfo) => (w.children ?? []).filter((c) => c.cls === "Text").map((c) => parseAuthDialog(c.text)).find((p) => !!p);

export function textHash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619) >>> 0;
  return h;
}

export const PROGRAM_METHODS = ["Workbench.RunCmd", "Workbench.RunProcess"];

export type AuthChoice = "yes" | "no" | "yes_to_all" | "report";

export interface AuthInput {
  mode: AuthMode;
  inScope: boolean;
  parsed?: AuthDialog;
  inLoadSet?: boolean;
  presses: number;
}

export const AUTH_LOOP_LIMIT = 3;
export const AUTH_LOOP_WINDOW_MS = 60_000;

export const recentPresses = (times: number[] | undefined, now: number) => (times ?? []).filter((t) => now - t < AUTH_LOOP_WINDOW_MS).length;

export function decideAuth(a: AuthInput): { choice: AuthChoice; reason: string } {
  if (a.mode === "off") return { choice: "report", reason: "ENFUSION_SCRIPT_AUTH is off" };
  if (!a.inScope) return { choice: "report", reason: "this Workbench is outside the authorizeScripts scope" };
  if (a.presses >= AUTH_LOOP_LIMIT) return { choice: "report", reason: `loop limit: ${AUTH_LOOP_LIMIT} automatic answers for this call in 60 s` };
  if (a.mode === "all") return { choice: "yes_to_all", reason: "mode all answers Yes to All on every request" };
  if (!a.parsed) return { choice: "report", reason: "the dialog text could not be read, so it is left open" };
  if (a.inLoadSet === undefined) return { choice: "report", reason: "the addons this Workbench loaded could not be read, so it is left open" };
  if (!a.inLoadSet) return { choice: "no", reason: "the script is not in an addon this Workbench loaded" };
  if (PROGRAM_METHODS.includes(a.parsed.method)) return { choice: "report", reason: `${a.parsed.method} runs a program: the agent decides with wb_watch answer` };
  return { choice: "yes", reason: "a script in a loaded addon" };
}

export function programCommand(source: string, line: number, method: string): string | undefined {
  const lines = source.split(/\r?\n/);
  const window = lines.slice(Math.max(0, line - 1), line + 2).join("\n");
  const m = window.match(new RegExp(`${method.replace(".", "\\.")}\\s*\\(\\s*"((?:[^"\\\\]|\\\\.)*)"\\s*([,)+]?)`));
  if (!m || m[2] === "+") return undefined;
  return m[1].replace(/\\(["\\])/g, "$1");
}

export interface AuthLog {
  time: string;
  pid: number;
  choice: AuthChoice;
  parsed?: AuthDialog;
  addon?: string;
  mode: AuthMode;
  reason: string;
  explicit?: boolean;
  command?: string;
  git?: string;
  edds?: number;
}

const CHOICE_LABEL: Record<AuthChoice, string> = { yes: "YES", no: "NO", yes_to_all: "YES TO ALL", report: "LEFT OPEN" };

const clip = (s: string) => s.replace(/\s+/g, " ").slice(0, 200);

export function authLine(e: AuthLog): string {
  const p = e.parsed;
  const what = p ? `script '${clip(p.script)}:${p.line}' (${clip(e.addon ?? "not in a loaded addon")}) method '${p.method}'` : "script (unreadable) method (unreadable)";
  const cmd = p && PROGRAM_METHODS.includes(p.method) ? ` command ${e.command !== undefined ? `from the script source: '${clip(e.command)}'` : "not readable from source"}` : "";
  return (
    `AUTH ${e.time} PID ${e.pid} ${CHOICE_LABEL[e.choice]}${e.explicit ? " explicit" : ""} ${what}${cmd} mode ${e.mode} reason ${clip(e.reason)}` +
    (e.git ? ` [git: ${e.git}]` : "") +
    (e.edds !== undefined ? ` [edds changed in mounted folders, last 5 min: ${e.edds}]` : "")
  );
}

const CRASH_NAMES = ["crash.log", "console.log", "error.log", "script.log"];

export function crashFiles(names: string[]): { copy: string[]; missing: string[] } {
  const lower = new Map(names.map((n) => [n.toLowerCase(), n]));
  const dumps = names.filter((n) => /\.mdmp$/i.test(n));
  const copy = [...CRASH_NAMES.map((n) => lower.get(n)).filter((n): n is string => !!n), ...dumps];
  const missing = [...CRASH_NAMES.filter((n) => !lower.has(n)), ...(dumps.length ? [] : ["*.mdmp"])];
  return { copy, missing };
}

export interface CrashLog {
  time: string;
  pid: number;
  reason?: string;
  dir?: string;
  copied: { name: string; size: number }[];
  missing: string[];
  reporters: { pid: number; ended: boolean; why?: string }[];
}

export function crashLine(e: CrashLog): string {
  const files = e.copied.length ? ` (${e.copied.map((f) => `${f.name} ${f.size} bytes`).join(", ")})` : "";
  const missing = e.missing.length ? ` missing ${e.missing.join(", ")}` : "";
  const rep = e.reporters.length ? e.reporters.map((r) => (r.ended ? `${r.pid} ended` : `${r.pid} not ended (${r.why ?? "unknown"})`)).join(", ") : "none";
  return `CRASH ${e.time} PID ${e.pid} reason ${e.reason ?? "unknown"} copied ${e.copied.length} files to ${e.dir ?? "(no folder)"}${files}${missing} CrashReporter ${rep}`;
}
