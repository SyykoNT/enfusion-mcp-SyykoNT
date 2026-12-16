import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { z } from "zod";
import { MCP_HOME, SERVER_DOWNLOAD_DIR, type Config } from "../config.js";
import { CONTROL_ACTIONS, type ControlAction } from "../controls/actions.js";
import { MISSION_ROOT } from "../tools/mission-server.js";
import { EXTRACT_ROOT } from "../tools/pak-extract.js";
import { realPathOf } from "../utils/safe-path.js";
import { cutTo, readTree, windowFault, type BodyNode, type NodeRef, type Structure } from "./model.js";
import type { ToggleState, UiNode } from "../watchdog/win-helper.js";
import { namedFile } from "./roots.js";

export type Verdict = "allowed" | "denied";
export type Mode = "strict" | "confirm" | "open";

export interface DialogFacts {
  process: "workbench" | "crashreporter";
  windowClass: string;
  title: string;
  text: string;
  buttons: string[];
  structure: Structure;
}

export type Control = { kind: "button"; name: string } | { kind: "close" };

export interface Decision {
  verdict: Verdict;
  rule: string;
  why: string;
}

const OLD_CLOSE_MARKER = "[title bar Close]";

const DENY = /publish|workshop|upload|script authori[sz]ation|(?:run|runs|running|execute|executes|executing|launch|launches|launching|start|starts|starting)\s+(?:a|an|the)?\s*(?:program|process|command|executable)|RunCmd|RunProcess/i;

export type RootCheck = (text: string) => { ok: true } | { ok: false; why: string };

type Read = Extract<Structure, { known: true }>;

interface Entry {
  id: string;
  names: (d: DialogFacts, s: Read) => boolean;
  button?: string;
  close?: true;
  unchecked?: true;
}

export interface Step {
  type: string;
  name: string;
  automationId: string;
}

export interface ControlEntry {
  id: string;
  window: { className: string; title: string };
  path: Step[];
  action: ControlAction;
}

export interface Policy {
  mode: Mode;
  entries: Entry[];
  controls: ControlEntry[];
  auto: ReadonlySet<string>;
  bad?: string;
}

export interface PolicyCtx {
  policy: Policy;
  roots: RootCheck;
}

const norm = (s: string) => s.replace(/&/g, "").replace(/[\s​-‍⁠]+/g, " ").replace(/[.… ]+$/, "").trim().toLowerCase();

const REGISTER_TITLE = /register resource/;
const REGISTER_AS = /^(?:as )?(?:model|animation)$/;
const isRegister = (d: DialogFacts) => {
  const names = d.buttons.map(norm);
  return REGISTER_TITLE.test(norm(d.title)) || (names.some((b) => /\bmodel\b/.test(b)) && names.some((b) => /\banimation\b/.test(b)));
};
const buttonsOf = (nodes: BodyNode[]) => nodes.filter((n) => n.type === "Button").map((n) => n.name);

const seen = (d: DialogFacts) => [d.title, d.text, ...d.buttons, ...(d.structure.known ? d.structure.nodes.map((n) => n.name) : [])];
export const hardDenied = (strings: string[], process: DialogFacts["process"]) => process === "crashreporter" || strings.some((s) => DENY.test(s));
const isDenied = (d: DialogFacts) => hardDenied(seen(d), d.process);

const shown = (n: NodeRef) => `${n.type || "(no type)"} ${JSON.stringify(cutTo(n.name, 100))}`;

function unmatchable(s: Read): string | undefined {
  if (s.bar) return `the title bar holds a non-system control: ${shown(s.bar)}`;
  const names = buttonsOf(s.nodes);
  if (!names.length) return "the dialog has no body button";
  if (s.stateful) return `the dialog holds a stateful control: ${shown(s.stateful)}`;
  if (new Set(names).size !== names.length) return "a button name occurs twice";
  return undefined;
}

export const REGISTER_PROMPT: { root: { type: string; className: string }; windowClass: string; title: string; nodes: { depth: number; type: string; name: string | null }[] } = {
  root: { type: "Window", className: "QMessageBox" },
  windowClass: "Qt683QWindowIcon",
  title: "Register Resource File(s)",
  nodes: [
    { depth: 0, type: "Image", name: "" },
    { depth: 0, type: "Text", name: null },
    { depth: 0, type: "Group", name: "" },
    { depth: 1, type: "Button", name: "as Model" },
    { depth: 1, type: "Button", name: "as Animation" },
    { depth: 1, type: "Button", name: "Cancel" },
    { depth: 0, type: "CheckBox", name: "The same for all FBX files" },
  ],
};
const REGISTER_TEXT = /^File (.*) is ambiguous\. Do you want to register it as a model or as an animation\?$/;
const rootInput = (d: DialogFacts) => `${d.title}\n${d.text}`;
const isPromptText = (text: string, input: string) => {
  const path = REGISTER_TEXT.exec(text)?.[1];
  const named = namedFile(input);
  return "path" in named && named.path === path && /\.fbx$/i.test(named.path);
};
const isPromptShape = (d: DialogFacts, s: Read) =>
  s.root.type === REGISTER_PROMPT.root.type &&
  s.root.className === REGISTER_PROMPT.root.className &&
  !s.root.titleBar &&
  d.windowClass === REGISTER_PROMPT.windowClass &&
  d.title === REGISTER_PROMPT.title &&
  s.nodes.length === REGISTER_PROMPT.nodes.length &&
  REGISTER_PROMPT.nodes.every((r, i) => s.nodes[i].depth === r.depth && s.nodes[i].type === r.type && (r.name === null ? isPromptText(s.nodes[i].name, rootInput(d)) : s.nodes[i].name === r.name));

const BUILT_IN: Entry[] = [
  { id: "register-cancel", names: () => true, button: "Cancel" },
  { id: "register-as-model", names: () => true, button: "as Model", unchecked: true },
  { id: "register-as-animation", names: () => true, button: "as Animation", unchecked: true },
];

export const BUILT_IN_IDS = BUILT_IN.map((e) => e.id);

export function registerRecord(
  win: Parameters<typeof windowFault>[0],
  tree: { root: UiNode; truncated: boolean; incomplete?: boolean; foreign?: number } | { unavailable: string } | undefined
): { outcome: "eligible"; checkBox: ToggleState } | { outcome: "recorded, not eligible" | "not recorded"; why: string } {
  if (!tree || "unavailable" in tree) return { outcome: "not recorded", why: tree?.unavailable ?? "no tree was read" };
  const { texts, buttons, structure: s } = readTree(tree.root, tree.truncated || !!tree.incomplete, win, tree.foreign);
  if (!s.known) return { outcome: "not recorded", why: s.why };
  const d: DialogFacts = { process: "workbench", windowClass: win.cls ?? "", title: win.text ?? "", text: texts.join("\n"), buttons: buttons.map((b) => b.name), structure: s };
  const no = (why: string) => ({ outcome: "recorded, not eligible" as const, why });
  if (!isPromptShape(d, s)) return no("the root, window class, title, body or .fbx path differs from the pinned register prompt, or it has a title bar");
  if (isDenied(d)) return no("the deny list names it");
  const checkBox = s.nodes[s.nodes.length - 1].toggle ?? "unread";
  return checkBox === "unread" ? no("the check box state cannot be read") : { outcome: "eligible", checkBox };
}

export function unreadable(d: DialogFacts): string | undefined {
  const s = d.structure;
  if (!s.known) return `structure unknown: ${s.why}`;
  return isPromptShape(d, s) ? undefined : unmatchable(s);
}

function once(ctx: PolicyCtx): PolicyCtx {
  let got: ReturnType<RootCheck> | undefined;
  return { ...ctx, roots: (text) => (got ??= ctx.roots(text)) };
}

function registerGate(d: DialogFacts, c: Control, ctx: PolicyCtx): { ok: true } | { ok: false; why: string } {
  if (!isRegister(d)) return { ok: true };
  if (c.kind === "close") return { ok: false, why: "a register resource dialog is answered only as Model, as Animation or with Cancel" };
  const b = norm(c.name);
  if (b === "cancel") return { ok: true };
  if (REGISTER_AS.test(b)) return ctx.roots(rootInput(d));
  return { ok: false, why: "a register resource dialog is answered only as Model, as Animation or with Cancel" };
}

const deny = (rule: string, why: string): Decision => ({ verdict: "denied", rule, why });

export function decideAll(d: DialogFacts, controls: Control[], ctx: PolicyCtx): Decision[] {
  const c = once(ctx);
  return controls.map((x) => decide(d, x, c));
}

export function decide(d: DialogFacts, control: Control, ctx: PolicyCtx): Decision {
  const { policy } = ctx;
  if (policy.bad) return deny("policy", `the dialog policy cannot be used: ${policy.bad}`);
  if (policy.mode === "strict") return deny("mode strict", "the mode is strict, which presses nothing");
  const s = d.structure;
  const unknown = () => deny("structure unknown", `the dialog's structure is unknown (${s.known ? "" : s.why}), so nothing in it is pressed`);
  if (!s.known && s.suspect) return unknown();
  if (isDenied(d)) return deny("deny list", d.process === "crashreporter" ? "every CrashReporter dialog is denied" : "the title, text, a button or another node names Publish, Workshop, upload, Script Authorization or running a program, which no setting allows");
  if (!s.known) return unknown();
  const prompt = isPromptShape(d, s);
  const why = prompt ? undefined : unmatchable(s);
  if (why) return deny("unmatched", why);
  const hits = (prompt ? BUILT_IN : policy.entries).filter((e) => (control.kind === "close" ? e.close === true : e.button === control.name && buttonsOf(s.nodes).includes(control.name)) && e.names(d, s));
  if (!hits.length) return deny("no entry", "no exact entry names this dialog and this control");
  if (hits.length > 1) return deny("ambiguous", `more than one entry names this control: ${hits.map((e) => e.id).join(", ")}`);
  const [e] = hits;
  if (e.unchecked) {
    const box = s.nodes[s.nodes.length - 1];
    if (box.toggle !== "off") return deny("unmatched", `the check box ${JSON.stringify(box.name)} is ${box.toggle ?? "unread"}, not off`);
  }
  const r = registerGate(d, control, ctx);
  return r.ok ? { verdict: "allowed", rule: `entry ${e.id}`, why: `the entry ${e.id} allows this ${control.kind === "close" ? "title bar Close button" : "button"}` } : deny(`entry ${e.id}`, r.why);
}

export function autoAnswer(d: DialogFacts, ctx: PolicyCtx): string | undefined {
  const c = once(ctx);
  return ctx.policy.entries.find((e) => {
    if (!ctx.policy.auto.has(e.id) || e.button === undefined) return false;
    const r = decide(d, { kind: "button", name: e.button }, c);
    return r.verdict === "allowed" && r.rule === `entry ${e.id}`;
  })?.button;
}

const MAX_FILE_BYTES = 64 * 1024;

export const isLossy = (s: string) => !s.isWellFormed() || s.includes("\uFFFD");

const OLD_KEYS = ["titleContains", "textContains", "titlePattern", "textPattern"];

function looseEntry(json: unknown): string | undefined {
  const entries = (json as { entries?: unknown } | null)?.entries;
  if (!Array.isArray(entries)) return undefined;
  for (const [n, e] of entries.entries()) {
    if (typeof e !== "object" || e === null) continue;
    const old = OLD_KEYS.find((k) => k in e);
    if (old) return `entries.${n}: "${old}" is no longer allowed: an entry names its dialog only by its exact "windowClass", "title" and "bodyHash" from wb_dialogs`;
    if ("textHash" in e) return `entries.${n}: "textHash" is no longer allowed: copy "bodyHash" from wb_dialogs`;
    const { windowClass, title, bodyHash, buttons } = e as Record<string, unknown>;
    if (windowClass === undefined || title === undefined || bodyHash === undefined || !Array.isArray(buttons) || !buttons.length) {
      return `entries.${n}: an entry needs "windowClass" (the window class), "title" (the exact title), "bodyHash" (the body hash wb_dialogs shows) and "buttons" (every body button name, each once)`;
    }
    if (typeof bodyHash !== "string" || !/^[0-9a-f]{64}$/.test(bodyHash)) return `entries.${n}.bodyHash: must be the 64-character lower-case body hash wb_dialogs shows`;
    const twice = buttons.find((b, i) => buttons.indexOf(b) !== i);
    if (twice !== undefined) return `entries.${n}.buttons: names "${String(twice)}" twice`;
  }
  return undefined;
}

function lossyString(json: unknown): string | undefined {
  const { entries, auto } = (json ?? {}) as { entries?: unknown; auto?: unknown };
  const lossy = (v: unknown) => [v].flat().some((s) => typeof s === "string" && isLossy(s));
  for (const [n, e] of Array.isArray(entries) ? entries.entries() : []) {
    const key = Object.entries(e ?? {}).find(([, v]) => lossy(v))?.[0];
    if (key !== undefined) return `entries.${n}.${key}`;
  }
  return lossy(auto) ? "auto" : undefined;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function lossyAt(v: unknown, at: string): string | undefined {
  const stack: [unknown, string][] = [[v, at]];
  while (stack.length) {
    const [x, path] = stack.pop()!;
    if (typeof x === "string") {
      if (isLossy(x)) return path;
    } else if (x && typeof x === "object") {
      for (const [k, y] of Object.entries(x).reverse()) stack.push([y, `${path}.${k}`]);
    }
  }
  return undefined;
}

function looseControls(json: unknown): string | undefined {
  const controls = (json as { controls?: unknown } | null)?.controls;
  if (!Array.isArray(controls)) return undefined;
  if (controls.length > 100) return "controls: at most 100 entries";
  const extra = (at: string, o: Record<string, unknown>, keys: string[]) => {
    const k = Object.keys(o).find((x) => !keys.includes(x));
    return k === undefined ? undefined : `${at}: ${JSON.stringify(k)} is not allowed: a control entry names its window, path and action exactly`;
  };
  const length = (at: string, key: string, v: unknown, min: 0 | 1) => (typeof v === "string" && (v.length < min || v.length > 300) ? `${at}: "${key}" must be ${min} to 300 characters` : undefined);
  for (const [n, c] of controls.entries()) {
    if (!isObject(c)) continue;
    const at = `controls.${n}`;
    const unknown = extra(at, c, ["id", "window", "path", "action"]) ?? (isObject(c.window) ? extra(at, c.window, ["className", "title"]) : undefined);
    if (unknown) return unknown;
    const w = c.window;
    if (c.id === undefined || w === undefined || c.path === undefined || c.action === undefined || (isObject(w) && (w.className === undefined || w.title === undefined))) {
      return `${at}: an entry needs "id", "window" (with "className" and "title"), "path" and "action"`;
    }
    const long = isObject(w) ? (length(at, "className", w.className, 1) ?? length(at, "title", w.title, 1)) : undefined;
    if (long) return long;
    if (typeof c.action === "string" && !(CONTROL_ACTIONS as readonly string[]).includes(c.action)) return `${at}.action: must be one of ${CONTROL_ACTIONS.join(", ")}`;
    if (!Array.isArray(c.path)) continue;
    if (c.path.length < 1 || c.path.length > 25) return `${at}.path: must hold 1 to 25 steps`;
    for (const [k, s] of c.path.entries()) {
      if (!isObject(s)) continue;
      const step = `${at}.path.${k}`;
      const why =
        extra(step, s, ["type", "name", "automationId"]) ??
        length(step, "type", s.type, 1) ??
        length(step, "name", s.name, k === c.path.length - 1 ? 1 : 0) ??
        length(step, "automationId", s.automationId, 0) ??
        (s.type === "TitleBar" ? `${at}.path: a title bar control cannot be named` : undefined);
      if (why) return why;
    }
  }
  return undefined;
}

const Id = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "id must be lower case letters, digits and hyphens");

const ControlSchema = z
  .object({
    id: Id,
    window: z.object({ className: z.string(), title: z.string() }).strict(),
    path: z.array(z.object({ type: z.string(), name: z.string(), automationId: z.string() }).strict()),
    action: z.enum(CONTROL_ACTIONS),
  })
  .strict();

const FileSchema = z
  .object({
    version: z.literal(2),
    entries: z
      .array(
        z
          .object({
            id: Id,
            windowClass: z.string().min(1).max(300),
            title: z.string().min(1).max(300),
            bodyHash: z.string(),
            buttons: z.array(z.string().max(100)).max(100),
            button: z.string().min(1).max(100).optional(),
            close: z.literal(true).optional(),
          })
          .strict()
          .refine((e) => (e.button === undefined) !== (e.close === undefined), 'an entry needs exactly one of "button" (a body button) or "close": true (the title bar Close)')
          .refine((e) => e.button === undefined || norm(e.button) !== norm(OLD_CLOSE_MARKER), `"${OLD_CLOSE_MARKER}" is no longer a button name: use "close": true for the title bar Close`)
      )
      .max(100)
      .default([]),
    auto: z.array(z.string()).max(100).default([]),
    controls: z.array(ControlSchema).default([]),
  })
  .strict();

export type LocationCheck = (file: string) => { real: string } | { bad: string };

function spelledPath(p: string): string {
  try {
    return realpathSync.native(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT" || dirname(p) === p) throw e;
    return join(spelledPath(dirname(p)), basename(p));
  }
}

export function policyLocation(config: Partial<Config>): LocationCheck {
  return (file) => {
    const fold = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
    const inside = (dir: string) => ({ bad: `the policy file lies inside an addon or a project folder (${fold(dir)}); keep it outside them` });
    try {
      const real = spelledPath(resolve(file));
      const key = fold(real);
      for (let d = dirname(real); ; d = dirname(d)) {
        if (readdirSync(d).some((name) => name.toLowerCase().endsWith(".gproj"))) return inside(d);
        if (dirname(d) === d) break;
      }
      const roots = [
        config.projectPath,
        ...(config.addonsDir ?? "").split(","),
        config.packedPath,
        config.serverPath,
        config.steamcmdPath,
        config.serverProfilePath,
        config.clientProfilesRoot,
        config.crashLogsDir,
        config.workshopPath,
        SERVER_DOWNLOAD_DIR,
        EXTRACT_ROOT,
        MISSION_ROOT,
        join(MCP_HOME, "captures"),
      ];
      for (const root of roots) {
        if (!root?.trim()) continue;
        const base = realPathOf(root.trim());
        if (key.startsWith(base.endsWith(sep) ? base : base + sep)) return inside(base);
      }
      return { real };
    } catch (e) {
      return { bad: `the policy file's location could not be checked (${e instanceof Error ? e.message : String(e)}); it is refused` };
    }
  };
}

export function loadPolicy(location: LocationCheck, env: NodeJS.ProcessEnv = process.env, read: (file: string) => Uint8Array = (f) => readFileSync(f), size: (file: string) => number = (f) => statSync(f).size): Policy {
  const none = (bad: string): Policy => ({ mode: "confirm", entries: [], controls: [], auto: new Set(), bad });
  const rawMode = env.ENFUSION_DIALOG_MODE?.trim().toLowerCase() || "confirm";
  if (rawMode !== "strict" && rawMode !== "confirm" && rawMode !== "open") return none(`ENFUSION_DIALOG_MODE "${env.ENFUSION_DIALOG_MODE}" is not strict, confirm or open`);
  const file = env.ENFUSION_DIALOG_POLICY?.trim();
  if (!file) return { mode: rawMode, entries: [], controls: [], auto: new Set() };
  const bad = (why: string) => none(`ENFUSION_DIALOG_POLICY ${file}: ${why}`);
  const at = location(file);
  if ("bad" in at) return bad(at.bad);
  let raw: Uint8Array;
  try {
    const bytes = size(at.real);
    if (bytes > MAX_FILE_BYTES) return bad(`is over ${MAX_FILE_BYTES} bytes`);
    raw = read(at.real);
  } catch (e) {
    return bad(`cannot be read (${e instanceof Error ? e.message : String(e)})`);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    return bad("not valid UTF-8");
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    return bad(`is not JSON (${e instanceof Error ? e.message : String(e)})`);
  }
  if ((json as { version?: unknown } | null)?.version === 1) return bad('version 1 body hashes do not include depth; copy "bodyHash" again from wb_dialogs and set "version": 2');
  const lossy = lossyString(json) ?? lossyAt((json as { controls?: unknown } | null)?.controls, "controls");
  if (lossy) return bad(`${lossy}: not well-formed text`);
  const loose = looseEntry(json) ?? looseControls(json);
  if (loose) return bad(loose);
  const parsed = FileSchema.safeParse(json);
  if (!parsed.success) return bad(parsed.error.issues.map((i) => `${i.path.join(".") || "file"}: ${i.message}`).join("; "));
  const { entries, auto, controls } = parsed.data;
  const ids = new Set<string>(BUILT_IN_IDS);
  for (const e of [...entries, ...controls]) {
    if (ids.has(e.id)) return bad(`entry id "${e.id}" is used twice or is a built-in id`);
    ids.add(e.id);
  }
  const control = auto.find((id) => controls.some((c) => c.id === id));
  if (control !== undefined) return bad(`auto names "${control}", a control entry; only dialog entries can be answered by the watcher`);
  const unknown = auto.find((id) => !entries.some((e) => e.id === id));
  if (unknown !== undefined) return bad(`auto names "${unknown}", which is not an entry of this file`);
  const closing = auto.find((id) => entries.some((e) => e.id === id && e.close));
  if (closing !== undefined) return bad(`auto names "${closing}", an entry with "close": true; the watcher answers body buttons only`);
  return {
    mode: rawMode,
    auto: new Set(auto),
    controls: controls as ControlEntry[],
    entries: entries.map((e) => ({
      id: e.id,
      names: (d: DialogFacts, s: Read) => d.windowClass === e.windowClass && d.title === e.title && s.bodyHash === e.bodyHash && JSON.stringify(buttonsOf(s.nodes)) === JSON.stringify(e.buttons),
      button: e.button,
      close: e.close,
    })),
  };
}
