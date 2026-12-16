/// <reference lib="es2024.string" />

import { createHash, randomBytes } from "node:crypto";
import { isDialog, type WinInfo } from "../watchdog/signals.js";
import type { HelperWin, ToggleState, UiNode } from "../watchdog/win-helper.js";

export type ProcessKind = "workbench" | "crashreporter";
export interface Button {
  name: string;
  enabled: boolean | "unknown";
}
export interface Read {
  texts: string[];
  buttons: Button[];
  structure: Structure;
  childrenUnread?: true;
}
export interface BodyNode {
  depth: number;
  type: string;
  name: string;
  toggle?: ToggleState;
}
export type NodeRef = Pick<BodyNode, "type" | "name">;
export interface CheckBoxState {
  name: string;
  toggle: ToggleState;
  at: string;
  body: number;
}
export type Structure = { known: true; root: { type: string; className: string; titleBar: boolean }; nodes: BodyNode[]; bodyHash: string; close: boolean; boxes: CheckBoxState[]; bar?: NodeRef; stateful?: NodeRef } | { known: false; why: string; suspect?: true };

export const MAX_TEXT = 2000;
export const ID_TTL_MS = 120_000;

type ModalOptions = { refineAppModal?: boolean };
const WS_EX_NOACTIVATE = 0x08000000;

const appModalPeer = (w: WinInfo, o: WinInfo, options?: ModalOptions) =>
  o !== w && !!o.visible && !o.ownerUnread && !o.owner && o.enabled === false &&
  (!options?.refineAppModal || w.threadId == null || w.exStyle == null ||
    (!(w.exStyle & WS_EX_NOACTIVATE) && (o.threadId == null || o.threadId === w.threadId)));

export const isDialogWindow = (w: WinInfo, process: ProcessKind, wins: WinInfo[] = [], options?: ModalOptions) =>
  !w.unread && !!w.visible &&
  (process === "crashreporter" ||
    isDialog({ ...w, text: w.text ?? "" }) ||
    (!w.ownerUnread && !w.owner && w.enabled === true && wins.some((o) => appModalPeer(w, o, options) && !wins.some((d) => d.owner === o.hwnd && d.enabled !== false))));

export const isModal = (w: WinInfo, wins: WinInfo[] = [], options?: ModalOptions) =>
  !w.unread && !w.ownerUnread && w.enabled !== false && (w.ownerEnabled === false || (!w.owner && wins.some((o) => appModalPeer(w, o, options))));

const STATELESS = new Set(["Button", "Pane", "Group", "Text", "Image", "Separator", "ScrollBar", "ProgressBar", "Hyperlink", "MenuBar", "MenuItem", "SplitButton", "ToolBar"]);

const isSystem = (n: UiNode) =>
  (n.type === "Button" && ["Minimize", "Maximize", "Restore", "Close"].includes(n.name)) || (n.type === "MenuBar" && n.name === "System Menu Bar") || (n.type === "MenuItem" && n.name === "System");

const below = (n: UiNode): UiNode[] => n.children.flatMap((c) => [c, ...below(c)]);
const pair = (n: UiNode | undefined): NodeRef | undefined => n && { type: n.type, name: n.name };
const deep = (n: UiNode, depth: number): [UiNode, number][] => [[n, depth], ...n.children.flatMap((c) => deep(c, depth + 1))];

const checkBox = (n: UiNode) => (n.type === "CheckBox" ? { toggle: n.toggle ?? ("unread" as const) } : {});

const placed = (n: UiNode, at: string): [UiNode, string][] => [[n, at], ...n.children.flatMap((c, i) => placed(c, `${at}/${i}`))];

export function walkDialog(root: UiNode) {
  const bars = root.children.filter((c) => c.type === "TitleBar");
  const walked = root.children.filter((c) => c.type !== "TitleBar").flatMap((c) => deep(c, 0));
  const body = walked.map(([n]) => n);
  return {
    nodes: walked.map(([n, depth]): BodyNode => ({ depth, type: n.type, name: n.name, ...checkBox(n) })),
    boxes: placed(root, "")
      .filter(([n]) => n.type === "CheckBox")
      .map(([n, at]): CheckBoxState => ({ name: n.name, toggle: n.toggle ?? "unread", at, body: body.indexOf(n) })),
    buttons: body.filter((n) => n.type === "Button"),
    stateful: pair([...(root.type === "Window" ? [] : [root]), ...body].find((n) => !STATELESS.has(n.type))),
    bar: pair(bars.flatMap(below).find((n) => !isSystem(n)) ?? bars[1]),
  };
}

export const hashBody = (nodes: BodyNode[]) => createHash("sha256").update(JSON.stringify(nodes.map((n) => [n.depth, n.type, n.name])), "utf8").digest("hex");

function fault(type: string, cut: boolean | undefined, ...strings: unknown[]): string | undefined {
  const where = `in a ${type || "(no type)"} node`;
  if (cut) return `text may be cut ${where}`;
  if (!strings.every((s): s is string => typeof s === "string")) return `missing text ${where}`;
  return strings.every((s) => s.isWellFormed()) ? undefined : `not well-formed text ${where}`;
}

const childless = (w: Pick<HelperWin, "cls" | "children">) => w.cls === "#32770" && w.children === undefined;

export const windowFault = (w: Pick<HelperWin, "text" | "cls" | "cut" | "unread" | "ownerUnread" | "foreign" | "foreignChildren" | "namesTruncated" | "children" | "buttons">) =>
  w.unread ? "the window could not be read as Workbench-owned" : w.ownerUnread ? "the window's owner window could not be read" :
  fault("Window", w.cut || w.namesTruncated || !!w.foreign, w.text, w.cls) ?? (childless(w) ? "child windows not read in a Window node" : undefined) ?? (w.children ?? []).map((c) => fault(c.cls, c.cut, c.cls, c.text)).find(Boolean) ?? fault("Button", false, ...(w.buttons ?? []));

const str = (s: unknown) => (typeof s === "string" ? s : "");

const suspect = (why: string): Structure => ({ known: false, why, suspect: true });

export function readTree(root: UiNode, truncated: boolean, win: Parameters<typeof windowFault>[0], foreign = 0): Read {
  const { nodes, buttons, boxes, stateful, bar } = walkDialog(root);
  const bad = windowFault(win) ?? [root, ...below(root)].map((n) => fault(n.type, false, n.type, n.name, n.className)).find(Boolean);
  const structure: Structure = bad
    ? suspect(bad)
    : truncated || foreign > 0 || !!win.foreignChildren
      ? { known: false, why: "the UI Automation read was cut short" }
      : root.name !== win.text
        ? suspect("window title differs between reads")
        : { known: true, root: { type: root.type, className: root.className, titleBar: root.children.some((c) => c.type === "TitleBar") }, nodes, bodyHash: hashBody(nodes), close: !!closeNode(root), boxes, bar, stateful };
  return { texts: nodes.filter((n) => n.type === "Text").map((n) => str(n.name)), buttons: buttons.map((b) => ({ name: str(b.name), enabled: b.enabled })), structure };
}

export function closeNode(root: UiNode): UiNode | undefined {
  const found = root.children.filter((c) => c.type === "TitleBar").flatMap((t) => t.children.filter((b) => b.type === "Button" && (b.automationId === "Close" || (b.automationId === "" && b.name === "Close"))));
  return found.length === 1 ? found[0] : undefined;
}

export function readWindow(w: HelperWin, why: string): Read {
  const kids = w.children ?? [];
  const names = w.buttons ?? kids.filter((c) => c.cls === "Button").map((c) => c.text);
  const bad = windowFault(w);
  return {
    texts: kids.filter((c) => (c.cls === "Static" || c.cls === "Text") && c.text).map((c) => c.text),
    buttons: names.filter(Boolean).map((name) => ({ name, enabled: "unknown" as const })),
    structure: bad ? suspect(bad) : { known: false, why: `the UI Automation read was unavailable: ${why}` },
    ...(childless(w) ? { childrenUnread: true as const } : {}),
  };
}

export const cutTo = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max)} [cut: ${text.length - max} more characters]`);

export const cutText = (text: string) => cutTo(text, MAX_TEXT);

export interface Held {
  pid: number;
  hwnd: number;
  title: string;
  windowClass: string;
  created?: number;
  bodyHash?: string;
  boxes?: CheckBoxState[];
  process: ProcessKind;
  expires: number;
}

const held = new Map<string, Held>();

export const clearDialogIds = () => held.clear();

export const heldCount = () => held.size;

export function holdDialog(d: Omit<Held, "expires">, now = Date.now()): string {
  const id = `dlg-${randomBytes(6).toString("hex")}`;
  held.set(id, { ...d, expires: now + ID_TTL_MS });
  return id;
}

export function dialogById(id: string, now = Date.now()): Held | undefined {
  const h = held.get(id);
  if (!h) return undefined;
  if (now >= h.expires) {
    held.delete(id);
    return undefined;
  }
  return h;
}
