import { describe, expect, it } from "vitest";
import type { ControlAction } from "../../src/controls/actions.js";
import { actionsOf, flatten, type Control } from "../../src/controls/model.js";
import { decideControl, EDITOR_WINDOWS, editorFault, identityFault, fold, wordHit, type ControlFacts, type EditorPair } from "../../src/controls/policy.js";
import type { ControlEntry, Step } from "../../src/dialogs/policy.js";
import type { HelperWin, UiNode } from "../../src/watchdog/win-helper.js";
import { blockedWindows, indicators } from "../fixtures/dialog-app-modal.js";

const PAIR: EditorPair = { className: "Qt683QWindowIcon", rootAutomationId: "EditorRoot" };
const WINDOW = { className: PAIR.className, title: "World Editor" };

const node = (type: string, name: string, children: UiNode[] = [], over: Partial<UiNode> = {}): UiNode => ({ type, name, automationId: "", className: "", enabled: true, patterns: [], runtimeId: [], children, ...over });
const box = (name: string, over: Partial<UiNode> = {}) => node("CheckBox", name, [], { patterns: ["Toggle"], toggle: "off", ...over });
const root = (...children: UiNode[]) => node("Window", WINDOW.title, children, { automationId: PAIR.rootAutomationId });

it("keeps the editor refusal with disabled Workbench windows and input indicators", () => {
  const editor = { ...blockedWindows[0], hwnd: 12, enabled: true, threadId: 75045 };
  expect(editorFault(editor, [...blockedWindows, ...indicators, editor], root(), [PAIR])).toBe("it is a dialog or an owned window; see wb_dialogs");
});
const bar = (...children: UiNode[]) => node("ToolBar", "Tools", children);

const step = (type: string, name: string, automationId = ""): Step => ({ type, name, automationId });
const PATH = [step("ToolBar", "Tools"), step("CheckBox", "Grid")];
const entry = (over: Partial<ControlEntry> = {}): ControlEntry => ({ id: "mine", window: { ...WINDOW }, path: PATH, action: "toggle", ...over });

const policy = (controls: ControlEntry[] = [entry()], mode: "confirm" | "open" | "strict" = "confirm", bad?: string) => ({ mode, controls, bad });
const control = (tree: UiNode, ...names: string[]) => {
  const c = flatten(tree).find((x) => x.path.map((s) => s.name).join("/") === names.join("/"));
  if (!c) throw new Error(`no control ${names.join("/")}`);
  return c;
};
const facts = (c: Control, over: Partial<ControlFacts> = {}): ControlFacts => ({ process: "workbench", window: WINDOW, cut: false, control: c, ...over });
const GRID = () => control(root(bar(box("Grid"))), "Tools", "Grid");
const verdict = (c: Control, p = policy(), action: ControlAction = "toggle", over: Partial<ControlFacts> = {}) => decideControl(facts(c, over), action, p);

const named = (name: string, over: Partial<Step> = {}) => {
  const tree = root(bar(box(name, { automationId: over.automationId ?? "" })));
  const path = [PATH[0], step("CheckBox", name, over.automationId ?? "")];
  return { c: control(tree, "Tools", name), p: policy([entry({ path })]) };
};

describe("decideControl", () => {
  it("distinguishes unverified windows, owners and dropped structure", () => {
    const w = { hwnd: 1, text: "World Editor", cls: PAIR.className };
    expect(identityFault({ ...w, unread: true }, root())).toBe("the window could not be read as Workbench-owned");
    expect(identityFault({ ...w, ownerUnread: true }, root())).toBe("the window's owner window could not be read");
    expect(identityFault({ ...w, foreignChildren: 1 }, root())).toBe("the window structure is unknown");
  });
  it("R-1: one exact entry on a unique path is matched, in confirm and open", () => {
    for (const mode of ["confirm", "open"] as const) expect(verdict(GRID(), policy([entry()], mode))).toBe("matched (entry mine)");
    expect(GRID().toggle).toBe("off");
    expect(actionsOf(GRID())).toEqual(["toggle"]);
  });

  it("R-2: no entry, another action, two equal entries, no policy file", () => {
    expect(verdict(GRID(), policy([]))).toBe("denied (no entry)");
    expect(verdict(GRID(), policy([entry({ action: "invoke" })]))).toBe("denied (no entry)");
    expect(verdict(GRID(), policy([entry(), entry({ id: "also" })]))).toBe("denied (ambiguous)");
  });

  it("R-3: a near miss on any present key is no entry", () => {
    const base = "Café & grid";
    const c = control(root(bar(box(base, { automationId: "Grid.Id" }))), "Tools", base);
    const path = [PATH[0], step("CheckBox", base, "Grid.Id")];
    const hit = (p: Step[], window = WINDOW) => decideControl(facts(c), "toggle", policy([entry({ path: p, window })]));
    expect(hit(path)).toBe("matched (entry mine)");
    const last = (over: Partial<Step>) => [path[0], { ...path[1], ...over }];
    for (const name of ["café & grid", `${base} `, "Café grid", "Café & grid", "Café & gr​id"]) expect(hit(last({ name })), name).toBe("denied (no entry)");
    for (const automationId of ["grid.id", "Grid.Id ", ""]) expect(hit(last({ automationId })), automationId).toBe("denied (no entry)");
    expect(hit(last({ type: "Checkbox" }))).toBe("denied (no entry)");
    expect(hit([{ ...path[0], name: "tools" }, path[1]])).toBe("denied (no entry)");
    expect(hit([path[1]])).toBe("denied (no entry)");
    expect(hit(path, { ...WINDOW, title: "world editor" })).toBe("denied (no entry)");
    expect(hit(path, { ...WINDOW, className: "Qt683qwindowicon" })).toBe("denied (no entry)");
  });

  it("R-4: duplicate siblings and their descendants have no unique path; a unique parent and an unrelated sibling keep theirs", () => {
    const asTarget = flatten(root(bar(box("Grid"), box("Grid"), box("Axis"))));
    expect(asTarget.filter((c) => c.path.at(-1)!.name === "Grid").map((c) => verdict(c))).toEqual(["denied (no unique path)", "denied (no unique path)"]);
    expect(verdict(asTarget.find((c) => c.path.at(-1)!.name === "Axis")!)).toBe("denied (no entry)");
    const asAncestor = flatten(root(bar(box("Grid")), bar()));
    expect(asAncestor.map((c) => c.unique)).toEqual([false, false, false]);
    expect(verdict(asAncestor[1])).toBe("denied (no unique path)");
    expect(verdict(asAncestor[1], policy([]))).toBe("denied (no unique path)");
    const parent = flatten(root(node("ToolBar", "Tools", [box("Grid"), box("Grid")], { patterns: ["Toggle"] })));
    expect(verdict(parent[0], policy([entry({ path: [PATH[0]] })]))).toBe("matched (entry mine)");
    const far = flatten(root(bar(box("Grid"), ...Array.from({ length: 150 }, (_, i) => box(`b${i}`)), box("Grid"))));
    expect(verdict(far[1])).toBe("denied (no unique path)");
  });

  it("R-5: an unread window identity denies all; a lossy step denies it and its subtree, not a sibling", () => {
    expect(verdict(GRID(), policy(), "toggle", { unread: "the title may be cut" })).toBe("denied (structure unknown)");
    for (const bad of ["a\ud800b", "a�b", null as unknown as string]) {
      for (const over of [{ name: bad }, { automationId: bad }, { type: bad }]) {
        const all = flatten(root(node("Group", "g", [box("Inside")], over), bar(box("Grid"))));
        expect(all.slice(0, 2).map((c) => verdict(c)), JSON.stringify(over)).toEqual(["denied (structure unknown)", "denied (structure unknown)"]);
        expect(verdict(all[3])).toBe("matched (entry mine)");
      }
    }
  });

  it("R-6: a bad policy and mode strict come first, then structure unknown, then the deny list", () => {
    const { c, p } = named("Publish");
    expect(decideControl(facts(c), "toggle", { ...p, mode: "strict" })).toBe("denied (mode strict)");
    expect(decideControl(facts(c), "toggle", p)).toBe("denied (deny list)");
    expect(verdict(GRID(), policy([entry()], "confirm", "broken"))).toBe("denied (policy: the policy cannot be used, see the note)");
    const lossy = named("Publish \ud800");
    expect(decideControl(facts(lossy.c), "toggle", lossy.p)).toBe("denied (structure unknown)");
    expect(decideControl(facts(c, { unread: "cut" }), "toggle", p)).toBe("denied (structure unknown)");
  });

  it("R-7: the deny list in every string, raw and folded, in confirm and open, with an exact entry; a CrashReporter always", () => {
    const words = ["Publish", "Workshop", "upload", "Script Authorization Required", "run a program", "RunCmd", "Ｐｕｂｌｉｓｈ", "Pub​lish"];
    for (const word of words) {
      for (const mode of ["confirm", "open"] as const) {
        const name = named(word);
        expect(decideControl(facts(name.c), "toggle", { ...name.p, mode }), word).toBe("denied (deny list)");
      }
      const id = named("Grid", { automationId: word });
      expect(decideControl(facts(id.c), "toggle", id.p), word).toBe("denied (deny list)");
      const ancestor = control(root(node("ToolBar", word, [box("Grid")])), word, "Grid");
      expect(verdict(ancestor, policy([entry({ path: [step("ToolBar", word), PATH[1]] })])), word).toBe("denied (deny list)");
      const ancestorId = control(root(node("ToolBar", "Tools", [box("Grid")], { automationId: word })), "Tools", "Grid");
      expect(verdict(ancestorId), word).toBe("denied (deny list)");
      const window = { ...WINDOW, title: `${word} - World Editor` };
      expect(verdict(GRID(), policy([entry({ window })]), "toggle", { window }), word).toBe("denied (deny list)");
    }
    expect(verdict(GRID(), policy(), "toggle", { process: "crashreporter" })).toBe("denied (deny list)");
  });

  it("R-8 and X11: a word of each set refuses, whatever the writing, with an exact entry", () => {
    const sets: Record<string, string[]> = {
      "data-loss": ["Delete", "overwrite", "Discard changes", "Remove", "replaced", "Déleté", "Del​ete"],
      "save-or-lose": ["Save", "SAVE", "Autosave", "Autosaved", "SaveAs", "save_as", "Quicksaves", "Autosaving", "Säve", "Lose", "Revert", "reloading", "loss"],
      "process-end": ["Restart", "Exit", "Quit", "Close", "Shutdown", "shut down", "ShutDown", "Terminate"],
      "process-start": ["Play", "peer", "Server", "client", "Launch", "Build", "Start", "Run", "Ｐｌａｙ"],
      "look-alike": ["Рlay", "Cοpy"],
    };
    for (const [set, list] of Object.entries(sets)) {
      for (const word of list) {
        expect(wordHit(word), word).toBe(set);
        const { c, p } = named(word);
        expect(decideControl(facts(c), "toggle", p), word).toBe(`denied (word: ${set}, ${JSON.stringify(word)})`);
      }
    }
    const id = named("Grid", { automationId: "btn_delete" });
    expect(decideControl(facts(id.c), "toggle", id.p)).toBe('denied (word: data-loss, "btn_delete")');
    const ancestorId = control(root(node("ToolBar", "Tools", [box("Grid")], { automationId: "AutosaveBar" })), "Tools", "Grid");
    expect(verdict(ancestorId)).toBe('denied (word: save-or-lose, "AutosaveBar")');
    for (const window of [{ ...WINDOW, title: "Save - World Editor" }, { ...WINDOW, className: "QtServer" }]) {
      expect(verdict(GRID(), policy([entry({ window })]), "toggle", { window })).toMatch(/^denied \(word: /);
    }
  });

  it("X11: an unrelated substring is no word", () => {
    for (const word of ["Display", "Played", "Closed", "Runtime", "Replay", "Playground", "Buildings", "Exited", "Saver", "Rebuilding", "Shut", "Down", "lossless", "unsaveable", "Grid"]) {
      expect(wordHit(word), word).toBeUndefined();
    }
    expect(fold("Ｓäv​e")).toBe("Save");
  });

  it("R-10: structure refusals and no documented route", () => {
    const titleBar = control(root(node("TitleBar", "bar", [box("Grid")])), "bar", "Grid");
    expect(verdict(titleBar)).toBe("denied (title bar control)");
    const empty = control(root(bar(box(""))), "Tools", "");
    expect(verdict(empty)).toBe("denied (empty name)");
    const long = "x".repeat(301);
    const big = named(long);
    expect(decideControl(facts(big.c), "toggle", big.p)).toBe("denied (string over 300 characters)");
    const menu = root(node("MenuBar", "", [node("MenuItem", "Help", [], { patterns: ["ExpandCollapse"] })]));
    const help = control(menu, "", "Help");
    const path = [step("MenuBar", ""), step("MenuItem", "Help")];
    const menuPolicy = policy([entry({ path, action: "expand" }), entry({ id: "m", path, action: "menu" })]);
    expect(actionsOf(help)).toEqual(["expand", "collapse", "menu"]);
    expect(verdict(help, menuPolicy, "expand")).toBe("denied (a top menu item takes menu only)");
    expect(verdict(help, menuPolicy, "menu")).toBe('no documented route (type "MenuItem", action menu, patterns ["ExpandCollapse"])');
    expect(verdict(GRID(), policy(), "invoke")).toBe('no documented route (type "CheckBox", action invoke, patterns ["Toggle"])');
    const document = control(root(node("Document", "text", [], { patterns: ["Value"] })), "text");
    expect(actionsOf(document)).toEqual([]);
    expect(verdict(document, policy(), "set_text")).toMatch(/^no documented route \(type "Document", action set_text/);
    const edit = control(root(node("Edit", "n", [], { patterns: ["Value", "Invoke", "SelectionItem"] })), "n");
    expect(actionsOf(edit)).toEqual(["invoke", "set_text", "select"]);
  });

  it("R-11 and X8: a cut tree is unknown only after one exact entry; zero and two entries stay denied", () => {
    const cut = { cut: true };
    expect(verdict(GRID(), policy(), "toggle", cut)).toBe("unknown (tree cut)");
    expect(verdict(GRID(), policy([]), "toggle", cut)).toBe("denied (no entry)");
    expect(verdict(GRID(), policy([entry(), entry({ id: "b" })]), "toggle", cut)).toBe("denied (ambiguous)");
    expect(verdict(GRID(), policy(), "invoke", cut)).toMatch(/^no documented route/);
  });

  it("a window refusal comes after the words and before the structure", () => {
    const over = { notEditor: "it is a dialog or an owned window; see wb_dialogs" };
    expect(verdict(GRID(), policy(), "toggle", over)).toBe("denied (window: it is a dialog or an owned window; see wb_dialogs)");
    const { c, p } = named("Save");
    expect(decideControl(facts(c, over), "toggle", p)).toMatch(/^denied \(word: /);
    expect(decideControl(facts(control(root(bar(box(""))), "Tools", ""), over), "toggle", p)).toMatch(/^denied \(window: /);
  });
});

describe("editorFault", () => {
  const win = (over: Partial<HelperWin> = {}): HelperWin => ({ hwnd: 4, cls: WINDOW.className, text: WINDOW.title, visible: true, enabled: true, owner: 0, ownerEnabled: null, ...over });
  const fault = (wins: HelperWin[], over: { root?: UiNode | undefined; editors?: EditorPair[] } = {}) => {
    const w = wins[0];
    const r = "root" in over ? over.root : node("Window", w.text, [], { automationId: PAIR.rootAutomationId });
    return editorFault(w, wins, r, over.editors ?? [PAIR]);
  };

  it("X1: the production list is empty, and a window like the recorded pair on every field is not an Editor window", () => {
    expect(EDITOR_WINDOWS).toEqual([]);
    const twin = win();
    expect(editorFault(twin, [twin], root(), [PAIR])).toBeUndefined();
    const why = editorFault(twin, [twin], root(), EDITOR_WINDOWS);
    expect(why).toBe("no editor discriminator recorded");
    expect(verdict(GRID(), policy(), "toggle", { notEditor: why })).toBe("denied (window: no editor discriminator recorded)");
  });

  it("R-9: every window that is not an Editor window, by its condition", () => {
    expect(fault([win()])).toBeUndefined();
    expect(fault([win({ text: "Titled tool" })], { editors: [{ ...PAIR, rootAutomationId: "Other" }] })).toBe("not a recorded editor window");
    expect(fault([win({ cls: "#32770" })], { editors: [{ ...PAIR, className: "#32770" }] })).toMatch(/dialog/);
    const main = win({ hwnd: 9, text: "Main" });
    expect(fault([win(), { ...main, enabled: false }])).toMatch(/dialog/);
    expect(fault([win({ owner: 9, ownerEnabled: true }), main])).toMatch(/owned/);
    const third = win({ hwnd: 8, text: "Third", enabled: false });
    const modal = win({ hwnd: 7, text: "Box", owner: 8, ownerEnabled: false });
    expect(fault([win(), third, modal])).toBe("a modal window is open; see wb_dialogs");
    expect(fault([win({ enabled: false })])).toBe("the window is disabled");
    expect(fault([win(), win({ hwnd: 5 })])).toMatch(/no unique window/);
    expect(fault([win()], { root: node("Menu", WINDOW.title, [], { automationId: PAIR.rootAutomationId }) })).toBe('the root control type is "Menu", not Window');
    expect(fault([win({ owner: undefined })])).toMatch(/state is unread/);
    expect(fault([win({ enabled: undefined })])).toMatch(/state is unread/);
    expect(fault([win()], { root: undefined })).toBe("the root of its tree is unread");
    expect(fault([win()], { root: node(null as unknown as string, WINDOW.title) })).toBe("the root of its tree is unread");
    expect(fault([win()], { root: node("Window", "other") })).toBe("the title differs from the root name");
    expect(fault([win({ cut: true })])).toBe("the title may be cut");
  });

  it("R-9: an unrelated non-modal owned window leaves the Editor window eligible", () => {
    expect(fault([win(), win({ hwnd: 6, text: "Tool", owner: 4, ownerEnabled: true })])).toBeUndefined();
  });

  it("X2 and X7: a peer input that is unread, cut or lossy is unknown, never false", () => {
    const peer = (over: Partial<HelperWin>) => fault([win(), win({ hwnd: 6, text: "Tool", owner: 4, ownerEnabled: true, ...over })]);
    for (const over of [{ cut: true, text: "World Ed" }, { text: "a\ud800" }, { text: "a�" }, { cls: "c\ud800" }, { cls: "c�" }]) expect(peer(over), JSON.stringify(over)).toBe("another window's title or class is unread");
    for (const over of [{ ownerEnabled: null }, { enabled: undefined }, { owner: undefined }]) expect(peer(over), JSON.stringify(over)).toBe("another window's enabled or owner state is unread");
    for (const bad of ["a\ud800", "a�"]) {
      expect(fault([win({ text: bad })])).toBe("the title or class is unread");
      expect(fault([win()], { root: node("Window", WINDOW.title, [], { automationId: bad }) })).toBe("the root of its tree is unread");
    }
  });
});

function random(seed: number) {
  return (n: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (((t ^ (t >>> 14)) >>> 0) % n);
  };
}

describe("D4: seeded entry matching", () => {
  const NAMES = ["a", "A", "a ", "é", "é"];
  const IDS = ["", "x"];
  const TYPES = ["Group", "CheckBox"];
  const ACTIONS: ControlAction[] = ["toggle", "invoke"];

  function run(seed: number, cut: boolean, cases: number) {
    const r = random(seed);
    const pick = <T>(list: T[]) => list[r(list.length)];
    const make = (depth: number): UiNode[] => Array.from({ length: 1 + r(depth ? 2 : 3) }, () => node(pick(TYPES), pick(NAMES), depth < 2 ? make(depth + 1) : [], { automationId: pick(IDS), patterns: ["Toggle", "Invoke"] }));
    const counts = { matched: 0, unknown: 0, noEntry: 0, ambiguous: 0, notUnique: 0 };
    for (let n = 0; n < cases; n++) {
      const tree = root(...make(0));
      const all = flatten(tree);
      const target = all[r(all.length)];
      const action = pick(ACTIONS);
      const mutate = (path: Step[]): Step[] => {
        const k = r(path.length);
        const m = r(5);
        if (m === 0) return path;
        if (m === 1) return path.map((s, i) => (i === k ? { ...s, name: pick(NAMES) } : s));
        if (m === 2) return path.map((s, i) => (i === k ? { ...s, automationId: pick(IDS) } : s));
        if (m === 3) return path.map((s, i) => (i === k ? { ...s, type: pick(TYPES) } : s));
        return [...path, { type: "Group", name: "a", automationId: "" }];
      };
      const entries = Array.from({ length: r(4) }, (_, i) => ({ id: `e${i}`, window: r(8) ? WINDOW : { ...WINDOW, title: "World Editor " }, path: r(3) ? target.path : mutate(target.path), action: r(4) ? action : pick(ACTIONS) }));

      let level = tree.children;
      let unique = true;
      for (const s of target.path) {
        const same = level.filter((c) => c.type === s.type && c.name === s.name && c.automationId === s.automationId);
        unique = unique && same.length === 1;
        level = same.flatMap((c) => c.children);
      }
      const wanted = JSON.stringify([WINDOW.className, WINDOW.title, target.path.map((s) => [s.type, s.name, s.automationId]), action]);
      const exact = entries.filter((e) => JSON.stringify([e.window.className, e.window.title, e.path.map((s) => [s.type, s.name, s.automationId]), e.action]) === wanted);
      const want = !unique ? "denied (no unique path)" : !exact.length ? "denied (no entry)" : exact.length > 1 ? "denied (ambiguous)" : cut ? "unknown (tree cut)" : `matched (entry ${exact[0].id})`;
      const got = decideControl(facts(target, { cut }), action, policy(entries));
      if (got !== want) expect({ seed, n, got }).toEqual({ seed, n, got: want });
      counts[!unique ? "notUnique" : !exact.length ? "noEntry" : exact.length > 1 ? "ambiguous" : cut ? "unknown" : "matched"]++;
    }
    return counts;
  }

  it("complete trees: matched exactly when one entry equals window, path and action and the path is unique", () => {
    let passing = 0;
    for (const seed of [1, 2]) {
      const c = run(seed, false, 12_000);
      expect(Math.min(c.matched, c.noEntry, c.ambiguous, c.notUnique)).toBeGreaterThan(100);
      passing += c.matched + c.noEntry + c.ambiguous;
    }
    expect(passing).toBeGreaterThanOrEqual(10_000);
  });

  it("cut trees: unknown, never matched", () => {
    const c = run(3, true, 4000);
    expect(c.matched).toBe(0);
    expect(c.unknown).toBeGreaterThan(100);
  });
});
