import { cutTo, isDialogWindow, isModal } from "../dialogs/model.js";
import { hardDenied, type DialogFacts, type Policy } from "../dialogs/policy.js";
import type { WinInfo } from "../watchdog/signals.js";
import type { HelperWin, UiNode } from "../watchdog/win-helper.js";
import type { ControlAction } from "./actions.js";
import { hasRoute, isTopMenuItem, isUnread, type Control } from "./model.js";

export interface EditorPair {
  className: string;
  rootAutomationId: string;
}

export const EDITOR_WINDOWS: readonly EditorPair[] = [];

export function identityFault(w: HelperWin, root: UiNode | undefined): string | undefined {
  if (w.unread) return "the window could not be read as Workbench-owned";
  if (w.ownerUnread) return "the window's owner window could not be read";
  if (w.foreign || w.foreignChildren) return "the window structure is unknown";
  if (w.cut) return "the title may be cut";
  if (isUnread(w.cls) || isUnread(w.text)) return "the title or class is unread";
  if (!root) return "the root of its tree is unread";
  if ([root.type, root.name, root.automationId].some(isUnread)) return "the root of its tree is unread";
  if (root.name !== w.text) return "the title differs from the root name";
  return undefined;
}

export function editorFault(w: HelperWin, wins: HelperWin[], root: UiNode | undefined, editors: readonly EditorPair[]): string | undefined {
  if (!editors.length) return "no editor discriminator recorded";
  const identity = identityFault(w, root);
  if (identity) return identity;
  if (root!.type !== "Window") return `the root control type is ${JSON.stringify(cutTo(root!.type, 100))}, not Window`;
  const unread = (x: HelperWin) => x.visible !== true || typeof x.enabled !== "boolean" || typeof x.owner !== "number" || (x.owner !== 0 && typeof x.ownerEnabled !== "boolean");
  if (unread(w)) return "its visible, enabled or owner state is unread";
  const peers = wins.filter((x) => x.hwnd !== w.hwnd);
  if (peers.some((x) => x.unread)) return "the window could not be read as Workbench-owned";
  if (peers.some((x) => x.ownerUnread)) return "the window's owner window could not be read";
  if (peers.some((x) => x.cut || isUnread(x.cls) || isUnread(x.text))) return "another window's title or class is unread";
  if (peers.some(unread)) return "another window's enabled or owner state is unread";
  if (w.enabled !== true) return "the window is disabled";
  const all: WinInfo[] = wins;
  if (w.owner !== 0 || isDialogWindow(w, "workbench", all)) return "it is a dialog or an owned window; see wb_dialogs";
  if (all.some((x) => isModal(x, all))) return "a modal window is open; see wb_dialogs";
  if (peers.some((x) => x.cls === w.cls && x.text === w.text)) return "no unique window: another has the same class and title";
  if (!editors.some((e) => e.className === w.cls && e.rootAutomationId === root!.automationId)) return "not a recorded editor window";
  return undefined;
}

export const fold = (s: string) => s.normalize("NFKD").replace(/[\p{Cf}\p{M}]/gu, "").normalize("NFKC");

const words = (s: string) => new Set(s.split(" "));
const SETS: [string, Set<string>][] = [
  ["data-loss", words("delete deletes deleted deleting overwrite overwrites overwritten overwriting discard discards discarded discarding remove removes removed removing replace replaces replaced replacing")],
  ["save-or-lose", words("save saves saved saving lose loses losing lost loss revert reverts reverted reverting reload reloads reloaded reloading")],
  ["process-end", words("restart restarts restarting exit exits exiting quit quits quitting close closes closing shutdown terminate terminates terminating")],
  ["process-start", words("play peer server client launch launches launching build builds building start starts starting run runs running")],
];
const SAVE_ENDING = /(?:save|saves|saved|saving)$/;
const LOOK_ALIKE = /(?=\p{L})[\p{Script=Cyrillic}\p{Script=Greek}]/u;

export function wordHit(s: string): string | undefined {
  const f = fold(s);
  if (LOOK_ALIKE.test(f)) return "look-alike";
  const tokens = f.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2").split(/[^\p{L}\p{N}]+/u).filter(Boolean).map((t) => t.toLowerCase());
  if (tokens.some((t, i) => t === "shut" && tokens[i + 1] === "down")) return "process-end";
  return SETS.find(([set, list]) => tokens.some((t) => list.has(t) || (set === "save-or-lose" && SAVE_ENDING.test(t))))?.[0];
}

export interface ControlFacts {
  process: DialogFacts["process"];
  window: { className: string; title: string };
  unread?: string;
  notEditor?: string;
  cut: boolean;
  control: Control;
}

const deny = (why: string) => `denied (${why})`;

export function decideControl(f: ControlFacts, action: ControlAction, policy: Pick<Policy, "mode" | "bad" | "controls">): string {
  const { control, window } = f;
  const { path } = control;
  const last = path.at(-1)!;
  if (policy.bad) return deny("policy: the policy cannot be used, see the note");
  if (policy.mode === "strict") return deny("mode strict");
  if (f.unread || control.lossy) return deny("structure unknown");
  const strings = [window.title, window.className, ...path.flatMap((s) => [s.type, s.name, s.automationId])];
  if (hardDenied([...strings, ...strings.map(fold)], f.process)) return deny("deny list");
  for (const s of strings) {
    const set = wordHit(s);
    if (set) return deny(`word: ${set}, ${JSON.stringify(cutTo(s, 300))}`);
  }
  if (f.notEditor) return deny(`window: ${f.notEditor}`);
  if (path.some((s) => s.type === "TitleBar")) return deny("title bar control");
  if (!last.name) return deny("empty name");
  if (strings.some((s) => s.length > 300)) return deny("string over 300 characters");
  if (!control.unique) return deny("no unique path");
  if (action !== "menu" && isTopMenuItem(control)) return deny("a top menu item takes menu only");
  if (!hasRoute(control, action)) return `no documented route (type ${JSON.stringify(last.type)}, action ${action}, patterns ${JSON.stringify(control.patterns)})`;
  const hits = policy.controls.filter(
    (e) =>
      e.action === action &&
      e.window.className === window.className &&
      e.window.title === window.title &&
      e.path.length === path.length &&
      e.path.every((s, i) => s.type === path[i].type && s.name === path[i].name && s.automationId === path[i].automationId)
  );
  if (!hits.length) return deny("no entry");
  if (hits.length > 1) return deny("ambiguous");
  return f.cut ? "unknown (tree cut)" : `matched (entry ${hits[0].id})`;
}
