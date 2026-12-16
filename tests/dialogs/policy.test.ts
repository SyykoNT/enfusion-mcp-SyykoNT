import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { autoAnswer, BUILT_IN_IDS, registerRecord, decide as decideControl, decideAll as decideControls, loadPolicy, REGISTER_PROMPT, type Control, type DialogFacts, type Mode, type PolicyCtx, type RootCheck } from "../../src/dialogs/policy.js";
import { judge } from "../../src/dialogs/verdict.js";
import { readTree } from "../../src/dialogs/model.js";
import type { UiNode } from "../../src/watchdog/win-helper.js";
const HERE = (file: string) => ({ real: file });

const button = (name: string): Control => ({ kind: "button", name });
const CLOSE: Control = { kind: "close" };
const decide = (dialog: DialogFacts, name: string, c: PolicyCtx) => decideControl(dialog, button(name), c);
const decideAll = (dialog: DialogFacts, names: string[], c: PolicyCtx) => decideControls(dialog, names.map(button), c);
const every = (dialog: DialogFacts, c: PolicyCtx) => [...dialog.buttons.map((b) => decide(dialog, b, c)), decideControl(dialog, CLOSE, c)];

const INSIDE: RootCheck = () => ({ ok: true });
const OUTSIDE: RootCheck = () => ({ ok: false, why: "C:\\Elsewhere\\x.fbx is not inside an addon (no .gproj above it)" });

function ctx(mode: Mode = "confirm", file?: unknown, roots: RootCheck = INSIDE): PolicyCtx {
  const env: NodeJS.ProcessEnv = { ENFUSION_DIALOG_MODE: mode };
  if (file !== undefined) env.ENFUSION_DIALOG_POLICY = "C:\\policy.json";
  return { policy: loadPolicy(HERE, env, () => Buffer.from(typeof file === "string" ? file : JSON.stringify(file)), () => 100), roots };
}
const MODES: Mode[] = ["strict", "confirm", "open"];
const ACTING: Mode[] = ["confirm", "open"];

type Pair = [type: string, name: string, depth?: number];
const ui = (type: string, name: string, children: UiNode[] = []): UiNode => ({ type, name, automationId: "", className: "", enabled: true, patterns: [], runtimeId: [], children, ...(type === "CheckBox" ? { toggle: "off" as const } : {}) });
const nest = (pairs: Pair[]) => {
  const top: UiNode[] = [];
  const at: UiNode[] = [];
  for (const [type, name, depth = 0] of pairs) {
    const n = ui(type, name);
    (depth ? at[depth - 1].children : top).push(n);
    at[depth] = n;
  }
  return top;
};
const WIN = { text: "Notice", cls: "Qt683QWindowIcon" };
const CLEAN_BAR = [ui("Button", "Minimize"), ui("Button", "Maximize"), ui("Button", "Close"), ui("MenuBar", "System Menu Bar", [ui("MenuItem", "System")])];

interface Spec {
  process?: DialogFacts["process"];
  windowClass?: string;
  title?: string;
  text?: string;
  buttons?: string[];
  extra?: Pair[];
  nodes?: Pair[];
  bars?: UiNode[];
  truncated?: boolean;
  rootType?: string;
  rootClass?: string;
}
function d(spec: Spec = {}): DialogFacts {
  const body: Pair[] = spec.nodes ?? [["Text", spec.text ?? "Build finished."], ...(spec.extra ?? []), ...(spec.buttons ?? ["OK"]).map((b): Pair => ["Button", b])];
  const title = spec.title ?? "Notice";
  const root = { ...ui(spec.rootType ?? "Window", title, [...(spec.bars ?? [ui("TitleBar", "", CLEAN_BAR)]), ...nest(body)]), className: spec.rootClass ?? "" };
  const read = readTree(root, !!spec.truncated, { text: title, cls: spec.windowClass ?? "Qt683QWindowIcon" });
  return {
    process: spec.process ?? "workbench",
    windowClass: spec.windowClass ?? "Qt683QWindowIcon",
    title,
    text: read.texts.join("\n"),
    buttons: read.buttons.map((b) => b.name),
    structure: read.structure,
  };
}
const hashOf = (dlg: DialogFacts) => (dlg.structure.known ? dlg.structure.bodyHash : "0".repeat(64));
const exact = (dlg: DialogFacts, answer: string | { close: true }, id = "mine") => ({
  id,
  windowClass: dlg.windowClass,
  title: dlg.title,
  bodyHash: hashOf(dlg),
  buttons: [...dlg.buttons],
  ...(typeof answer === "string" ? { button: answer } : answer),
});
const FILE = (...entries: object[]) => ({ version: 2, entries });

const wording = (path: string) => `File ${path} is ambiguous. Do you want to register it as a model or as an animation?`;
const registerNodes = (path = "C:/Test/Addon/Assets/x.fbx"): Pair[] => REGISTER_PROMPT.nodes.map((n): Pair => [n.type, n.name ?? wording(path), n.depth]);
const registerSpec = (path?: string): Spec => ({ rootClass: "QMessageBox", bars: [], windowClass: REGISTER_PROMPT.windowClass, title: REGISTER_PROMPT.title, nodes: registerNodes(path) });
const REGISTER = d(registerSpec());
const gateSpec = (path = "C:/Test/Addon/Assets/x.fbx"): Spec => ({ title: "Register Resource File(s)", text: wording(path), buttons: ["as Model", "as Animation", "Cancel"] });
const GATE = d(gateSpec());
const QUIT_SPEC: Spec = { title: "Quit", text: "Save before exiting?", buttons: ["Yes", "No", "Cancel"] };
const QUIT = d(QUIT_SPEC);
const DELETE = d({ title: "Delete file?", text: "Delete it?", buttons: ["Yes", "No"] });
const BUILD = d();

describe("L1: no entry, no press", () => {
  it("every control of every matchable dialog is denied (no entry) in confirm and open, and by the mode in strict", () => {
    for (const dlg of [BUILD, QUIT, DELETE, d({ text: "Shut it down now." }), d({ title: "Export", text: "Exporting.", buttons: ["Cancel"] })]) {
      for (const mode of ACTING) for (const r of every(dlg, ctx(mode))) expect(r, `${dlg.text} ${mode}`).toMatchObject({ verdict: "denied", rule: "no entry" });
      for (const r of every(dlg, ctx("strict"))) expect(r).toMatchObject({ verdict: "denied", rule: "mode strict" });
    }
  });

  it("confirm is the default and the mode ignores case and spaces", () => {
    expect(loadPolicy(HERE, {}).mode).toBe("confirm");
    expect(loadPolicy(HERE, { ENFUSION_DIALOG_MODE: "" }).mode).toBe("confirm");
    expect(loadPolicy(HERE, { ENFUSION_DIALOG_MODE: " Open " }).mode).toBe("open");
  });
});

describe("L2, L11: an exact entry allows its one control in confirm and open, nothing in strict", () => {
  it("L2: on the Save before exiting replay (button No and close: true) and on Delete file?", () => {
    for (const dlg of [QUIT, DELETE]) {
      for (const [answer, control] of [["No", button("No")], [{ close: true }, CLOSE]] as const) {
        for (const mode of ACTING) {
          const c = ctx(mode, FILE(exact(dlg, answer as string)));
          expect(decideControl(dlg, control, c), `${dlg.title} ${mode} ${JSON.stringify(control)}`).toMatchObject({ verdict: "allowed", rule: "entry mine" });
          for (const other of [...dlg.buttons.map(button), CLOSE].filter((x) => JSON.stringify(x) !== JSON.stringify(control))) {
            expect(decideControl(dlg, other, c), `${dlg.title} ${mode} ${JSON.stringify(other)}`).toMatchObject({ verdict: "denied", rule: "no entry" });
          }
        }
      }
    }
  });

  it("L11: in strict the entry and the register built-ins press nothing", () => {
    const c = ctx("strict", FILE(exact(QUIT, "No"), exact(QUIT, { close: true }, "x")));
    for (const r of [...every(QUIT, c), ...every(REGISTER, c)]) expect(r).toMatchObject({ verdict: "denied", rule: "mode strict" });
    expect(autoAnswer(QUIT, ctx("strict", { ...FILE(exact(QUIT, "No")), auto: ["mine"] }))).toBeUndefined();
  });
});

describe("L3, C-P5: the body hash covers every body node's depth, type, name, order and count", () => {
  const base: Pair[] = [["Text", "Save before exiting?"], ["Button", "Yes"], ["Button", "No"], ["Text", "second"]];
  const edits: [string, Pair[]][] = [
    ["an empty Text before", [["Text", ""], ...base]],
    ["an empty Text between", [base[0], ["Text", ""], ...base.slice(1)]],
    ["an empty Text after", [...base, ["Text", ""]]],
    ["a Text turned Group", [["Group", "Save before exiting?"], ...base.slice(1)]],
    ["two Text nodes swapped", [base[3], base[1], base[2], base[0]]],
    ["one character of a text", [["Text", "Save before exiting!"], ...base.slice(1)]],
    ["one character of a button", [base[0], ["Button", "Yes"], ["Button", "no"], base[3]]],
    ["an extra Image", [...base, ["Image", ""]]],
    ["an extra Pane", [["Pane", ""], ...base]],
    ["an extra node of an empty type", [...base, ["", ""]]],
  ];

  it("no edit matches the entry, and no two of these dialogs share a hash", () => {
    const original = d({ title: "Quit", nodes: base });
    const c = ctx("open", FILE(exact(original, "No")));
    expect(decide(original, "No", c).verdict).toBe("allowed");
    const hashes = new Set([hashOf(original)]);
    for (const [what, nodes] of edits) {
      const dlg = d({ title: "Quit", nodes });
      for (const r of every(dlg, c)) expect(r.verdict, what).toBe("denied");
      expect(decide(dlg, dlg.buttons.includes("No") ? "No" : "no", c), what).toMatchObject({ rule: what.includes("empty type") ? "unmatched" : "no entry" });
      hashes.add(hashOf(dlg));
    }
    expect(hashes.size).toBe(edits.length + 1);
  });

  it("the hash is SHA-256 of the JSON of the (depth, type, name) triples, nested nodes in depth-first pre-order, the title bar left out", () => {
    const tree = ui("Window", "t", [ui("TitleBar", "t", CLEAN_BAR), ui("Pane", "", [ui("Text", ""), ui("Group", "g", [ui("Button", "OK")])]), ui("Button", "Cancel")]);
    const s = readTree(tree, false, { ...WIN, text: "t" }).structure;
    const triples = [[0, "Pane", ""], [1, "Text", ""], [1, "Group", "g"], [2, "Button", "OK"], [0, "Button", "Cancel"]];
    expect(s).toMatchObject({ known: true, bodyHash: createHash("sha256").update(JSON.stringify(triples), "utf8").digest("hex") });
    expect(s.known && s.nodes.map((n) => [n.depth, n.type, n.name])).toEqual(triples);
    expect(readTree(ui("Window", "Notice", [ui("Text", ""), ui("Text", "done")]), false, WIN).texts).toEqual(["", "done"]);
  });

  it("the hash covers the whole text, past the 2,000 character cut", () => {
    const long = d({ title: "Long", text: `${"x ".repeat(1500)}end`, buttons: ["Yes", "No"] });
    const c = ctx("open", FILE(exact(long, "No")));
    expect(decide(long, "No", c).verdict).toBe("allowed");
    expect(decide(d({ title: "Long", text: `${"x ".repeat(1500)}enD`, buttons: ["Yes", "No"] }), "No", c).verdict).toBe("denied");
  });
});

describe("P1: nesting is part of the body hash", () => {
  it("a Text moved into the button Group, and a Group wrapped one level more, change the hash: an entry for one shows no entry on the other", () => {
    const flat: Pair[] = [["Text", "Done."], ["Group", ""], ["Button", "OK", 1]];
    const moved: Pair[] = [["Group", ""], ["Text", "Done.", 1], ["Button", "OK", 1]];
    const wrapped: Pair[] = [["Text", "Done."], ["Group", ""], ["Group", "", 1], ["Button", "OK", 2]];
    const level: Pair[] = [["Text", "Done."], ["Group", ""], ["Button", "OK"]];
    const all = [flat, moved, wrapped, level].map((nodes) => d({ nodes }));
    expect(new Set(all.map(hashOf)).size).toBe(4);
    for (const [i, one] of all.entries()) {
      const c = ctx("open", FILE(exact(one, "OK")));
      for (const [j, other] of all.entries()) expect(decide(other, "OK", c).rule, `${i} on ${j}`).toBe(i === j ? "entry mine" : "no entry");
    }
  });
});

describe("L4: other near misses match nothing", () => {
  const e = exact(QUIT, "No");
  it("window class, title, button order and count, and the button's spelling", () => {
    const entries: [string, object][] = [
      ["class case", { ...e, windowClass: "qt683QWindowIcon" }],
      ["class one character", { ...e, windowClass: "Qt683QWindowIcom" }],
      ["title case", { ...e, title: "QUIT" }],
      ["title space", { ...e, title: "Quit " }],
      ["buttons order", { ...e, buttons: ["No", "Yes", "Cancel"] }],
      ["buttons one more", { ...e, buttons: ["Yes", "No", "Cancel", "Help"] }],
      ["buttons one less", { ...e, buttons: ["Yes", "No"] }],
      ["button &No", { ...e, button: "&No" }],
      ["button no", { ...e, button: "no" }],
      ["button with a space", { ...e, button: "No " }],
    ];
    for (const [what, entry] of entries) {
      const c = ctx("open", FILE(entry));
      for (const name of [...QUIT.buttons, "&No", "no", "No "]) expect(decide(QUIT, name, c), `${what} ${name}`).toMatchObject({ verdict: "denied", rule: "no entry" });
      expect(judge(QUIT, c).match, what).toBe("none (no entry)");
    }
    expect(judge(QUIT, ctx("open", FILE(e))).match).toBe("entry mine (No); others denied (no entry)");
  });
});

describe("L5: a dialog that is not matchable is report only, also with an entry built from its own listing", () => {
  const cases: [string, Spec, string][] = [
    ["a check box", { text: "Done.", extra: [["CheckBox", "Save changes on exit"]] }, 'the dialog holds a stateful control: CheckBox "Save changes on exit"'],
    ["an Edit", { extra: [["Edit", "name"]] }, 'stateful control: Edit "name"'],
    ["a Custom node", { extra: [["Custom", "x"]] }, 'stateful control: Custom "x"'],
    ["an empty type", { extra: [["", "x"]] }, 'stateful control: (no type) "x"'],
    ["an unknown type", { extra: [["Pyramid", ""]] }, 'stateful control: Pyramid ""'],
    ["a long name, cut", { extra: [["CheckBox", "n".repeat(130)]] }, `CheckBox "${"n".repeat(100)} [cut: 30 more characters]"`],
    ["two buttons named No", { buttons: ["Yes", "No", "No"] }, "a button name occurs twice"],
    ["no body button", { text: "Loading...", buttons: [] }, "the dialog has no body button"],
  ];
  it("every control, Close included, is denied (unmatched) naming the reason; nothing matches and autoAnswer gives nothing", () => {
    for (const [what, spec, why] of cases) {
      const dlg = d(spec);
      const entries = [exact(dlg, { close: true }, "x"), ...(dlg.buttons.length ? [exact(dlg, dlg.buttons[0])] : [])];
      const file = FILE(...entries.map((e) => ({ ...e, buttons: [...new Set(e.buttons.length ? e.buttons : ["OK"])] })));
      for (const mode of ACTING) {
        const c = ctx(mode, { ...file, auto: dlg.buttons.length ? ["mine"] : [] });
        expect(c.policy.bad, what).toBeUndefined();
        for (const r of every(dlg, c)) {
          expect(r, what).toMatchObject({ verdict: "denied", rule: "unmatched" });
          expect(r.why, what).toContain(why);
        }
        expect(judge(dlg, c).match, what).toContain(why);
        expect(autoAnswer(dlg, c), what).toBeUndefined();
      }
    }
  });

  it("a TitleBar that is not the root's own is a body node, and stateful", () => {
    const tree = ui("Window", "Notice", [ui("Pane", "", [ui("TitleBar", "extra")]), ui("Button", "OK")]);
    expect(readTree(tree, false, WIN).structure).toMatchObject({ stateful: { type: "TitleBar", name: "extra" } });
  });

  it("stateless controls leave the dialog matchable", () => {
    for (const type of ["Pane", "Group", "Image", "Separator", "ScrollBar", "ProgressBar", "Hyperlink", "MenuBar", "MenuItem", "SplitButton", "ToolBar"]) {
      const dlg = d({ extra: [[type, "x"]] });
      expect(decide(dlg, "OK", ctx("open", FILE(exact(dlg, "OK")))).verdict, type).toBe("allowed");
    }
  });
});

describe("L6: the window's own title bar must hold only the system nodes", () => {
  const bar = (...extra: UiNode[]) => [ui("TitleBar", "Notice", [...CLEAN_BAR, ...extra])];
  it("a clean one (with MenuBar and MenuItem, or none at all) is neither a body node nor hashed", () => {
    const plain = d({ bars: [] });
    for (const bars of [bar(), [ui("TitleBar", "other name", [ui("Button", "Restore")])], [ui("TitleBar", "", CLEAN_BAR)]]) {
      const dlg = d({ bars });
      expect(hashOf(dlg)).toBe(hashOf(plain));
      expect(dlg.buttons).toEqual(["OK"]);
      expect(decide(dlg, "OK", ctx("open", FILE(exact(plain, "OK")))).verdict).toBe("allowed");
    }
  });

  it("anything else in it, or a second root TitleBar, is unmatched with the type and name, with or without an entry", () => {
    const cases: [string, UiNode[], string][] = [
      ["a check box", bar(ui("CheckBox", "Save changes on exit")), 'CheckBox "Save changes on exit"'],
      ["a button Discard", bar(ui("Button", "Discard")), 'Button "Discard"'],
      ["a text", bar(ui("Text", "Unsaved edits will be lost")), 'Text "Unsaved edits will be lost"'],
      ["a second TitleBar with a button", [...bar(), ui("TitleBar", "", [ui("Button", "Discard")])], 'Button "Discard"'],
      ["a second clean TitleBar", [...bar(), ui("TitleBar", "two", [ui("Button", "Close")])], 'TitleBar "two"'],
      ["Close with a trailing space", bar(ui("Button", "Close ")), 'Button "Close "'],
      ["a system menu of another name", bar(ui("MenuBar", "System")), 'MenuBar "System"'],
      ["a node below a system node", bar(ui("MenuItem", "System", [ui("CheckBox", "deep")])), 'CheckBox "deep"'],
    ];
    const good = d({ bars: [] });
    for (const [what, bars, named] of cases) {
      const dlg = d({ bars });
      for (const file of [undefined, FILE(exact(good, "OK"), exact(good, { close: true }, "x"))]) {
        for (const r of every(dlg, ctx("open", file))) {
          expect(r, what).toMatchObject({ verdict: "denied", rule: "unmatched" });
          expect(r.why, what).toBe(`the title bar holds a non-system control: ${named}`);
        }
      }
    }
  });
});

describe("L7: two or more entries for one control are ambiguous", () => {
  it("two file entries denied; two entries for different buttons each allow their own", () => {
    const same = ctx("open", FILE(exact(QUIT, "No", "a"), exact(QUIT, "No", "b"), exact(QUIT, { close: true }, "c"), exact(QUIT, { close: true }, "e")));
    for (const control of [button("No"), CLOSE]) expect(decideControl(QUIT, control, same)).toMatchObject({ verdict: "denied", rule: "ambiguous" });
    expect(judge(QUIT, same).match).toBe("none (no entry)");
    expect(judge(QUIT, same).verdicts).toEqual(["denied", "denied", "denied"]);
    const different = ctx("open", FILE(exact(QUIT, "No", "a"), exact(QUIT, "Yes", "b")));
    expect(decide(QUIT, "No", different)).toMatchObject({ verdict: "allowed", rule: "entry a" });
    expect(decide(QUIT, "Yes", different)).toMatchObject({ verdict: "allowed", rule: "entry b" });
  });

  it("a file entry equal to a register built-in is unmatched on that prompt, so the built-in alone decides", () => {
    for (const [b, id] of [["Cancel", "register-cancel"], ["as Model", "register-as-model"], ["as Animation", "register-as-animation"]]) {
      const c = ctx("open", { ...FILE(exact(REGISTER, b)), auto: ["mine"] });
      expect(decide(REGISTER, b, c)).toMatchObject({ verdict: "allowed", rule: `entry ${id}` });
      expect(judge(REGISTER, c).match).toBe("entry register-as-model (as Model), entry register-as-animation (as Animation), entry register-cancel (Cancel)");
      expect(autoAnswer(REGISTER, c)).toBeUndefined();
    }
  });
});

describe("L8: the recorded register prompt of 1.9.0.42: its three built-in answers", () => {
  const path = "C:/Test/Addon/Assets/Scratch/probe.fbx";
  const live = () => {
    const tree = ui("Window", "Register Resource File(s)", [
      ui("Image", ""),
      ui("Text", wording(path)),
      ui("Group", "", [ui("Button", "as Model"), ui("Button", "as Animation"), ui("Button", "Cancel")]),
      ui("CheckBox", "The same for all FBX files"),
    ]);
    const read = readTree({ ...tree, className: "QMessageBox" }, false, { ...WIN, text: "Register Resource File(s)" });
    return { process: "workbench" as const, windowClass: "Qt683QWindowIcon", title: "Register Resource File(s)", text: read.texts.join("\n"), buttons: read.buttons.map((b) => b.name), structure: read.structure };
  };

  it("the constants are the recorded window class, title and body nodes", () => {
    expect([REGISTER_PROMPT.windowClass, REGISTER_PROMPT.title]).toEqual(["Qt683QWindowIcon", "Register Resource File(s)"]);
    const s = live().structure;
    expect(s.known && s.nodes.map(({ toggle: _toggle, ...n }) => n)).toEqual(REGISTER_PROMPT.nodes.map((n) => ({ depth: n.depth, type: n.type, name: n.name ?? wording(path) })));
  });

  it("all three allowed inside the roots; outside, Model and Animation are refused by the gate and Cancel stays; Close has no entry", () => {
    for (const mode of ACTING) {
      for (const dlg of [live(), REGISTER]) {
        for (const [b, id] of [["as Model", "register-as-model"], ["as Animation", "register-as-animation"], ["Cancel", "register-cancel"]]) {
          expect(decide(dlg, b, ctx(mode)), b).toMatchObject({ verdict: "allowed", rule: `entry ${id}` });
        }
        expect(decideControl(dlg, CLOSE, ctx(mode))).toMatchObject({ verdict: "denied", rule: "no entry" });
        const roots = vi.fn(OUTSIDE);
        for (const [b, id] of [["as Model", "register-as-model"], ["as Animation", "register-as-animation"]]) {
          expect(decide(dlg, b, ctx(mode, undefined, roots)), b).toMatchObject({ verdict: "denied", rule: `entry ${id}`, why: expect.stringContaining("is not inside an addon") });
        }
        roots.mockClear();
        expect(decide(dlg, "Cancel", ctx(mode, undefined, roots)).verdict).toBe("allowed");
        expect(roots).not.toHaveBeenCalled();
        expect(judge(dlg, ctx(mode, undefined, OUTSIDE)).match).toBe("entry register-cancel (Cancel); others denied (register gate)");
      }
    }
  });

  it("a check box not read off leaves Model and Animation unmatched with the state named, and Cancel allowed", () => {
    for (const state of ["on", "indeterminate", "unread"] as const) {
      const dlg = live();
      if (dlg.structure.known) dlg.structure.nodes[dlg.structure.nodes.length - 1].toggle = state;
      const why = `the check box "The same for all FBX files" is ${state}, not off`;
      for (const b of ["as Model", "as Animation"]) expect(decide(dlg, b, ctx("open")), state).toEqual({ verdict: "denied", rule: "unmatched", why });
      expect(decide(dlg, "Cancel", ctx("open")).verdict).toBe("allowed");
      expect(judge(dlg, ctx("open")).match).toBe(`entry register-cancel (Cancel); others denied (${why})`);
    }
  });

  it("the built-ins are the three register answers and no other: no save prompt or leak assert one", () => {
    expect(BUILT_IN_IDS).toEqual(["register-cancel", "register-as-model", "register-as-animation"]);
    const files = (readdirSync("src", { recursive: true }) as string[]).filter((f) => f.endsWith(".ts"));
    for (const f of files) expect(readFileSync(join("src", f), "utf8"), f).not.toMatch(/save-prompt-cancel|leak-assert-ignore/);
  });

  it("a path under Saved/ or Deleted/ still has its Cancel: no word rule decides", () => {
    for (const p of ["C:/Test/Addon/Saved/x.fbx", "C:/Test/Addon/Deleted/x.fbx", "C:/Test/Addon/Exit/x.fbx"]) {
      expect(decide(d(registerSpec(p)), "Cancel", ctx("open")).verdict, p).toBe("allowed");
    }
  });

  it("the Script Authorization box of the record stays on the deny list", () => {
    const body: Pair[] = [["Image", ""], ["Text", "Allow script 'Scripts/WorkbenchGame/Probe/Probe_Plugins.c:43'\nto access potentially dangerous\nmethod 'Workbench.RunCmd'?"], ["Group", ""], ["Button", "Yes"], ["Button", "Yes to All"], ["Button", "No"], ["Button", "No to All"]];
    const dlg = d({ title: "Script Authorization Required", nodes: body, bars: [] });
    for (const mode of ACTING) {
      for (const b of dlg.buttons) expect(decide(dlg, b, ctx(mode, FILE(exact(dlg, b)))), b).toMatchObject({ verdict: "denied", rule: "deny list" });
    }
  });

  it("the gate on a file entry: Model and Animation denied outside the roots with the reason, allowed inside; Cancel passes unchecked", () => {
    const file = FILE(exact(GATE, "as Model", "m"), exact(GATE, "as Animation", "a"), exact(GATE, "Cancel", "c"));
    for (const b of ["as Model", "as Animation"]) {
      expect(decide(GATE, b, ctx("open", file, INSIDE)).verdict).toBe("allowed");
      const r = decide(GATE, b, ctx("open", file, OUTSIDE));
      expect(r.verdict).toBe("denied");
      expect(r.why).toContain("is not inside an addon");
    }
    const roots = vi.fn(OUTSIDE);
    expect(decide(GATE, "Cancel", ctx("open", file, roots)).verdict).toBe("allowed");
    expect(roots).not.toHaveBeenCalled();
  });
});

describe("the register match is the recorded tree, root included, with an .fbx path in the slot", () => {
  const near: [string, Spec][] = [
    ["a CheckBox root with every recorded child", { ...registerSpec(), rootType: "CheckBox" }],
    ["another root class", { ...registerSpec(), rootClass: "QDialog" }],
    ["a clean title bar", { ...registerSpec(), bars: [ui("TitleBar", "", CLEAN_BAR)] }],
    ["an empty title bar", { ...registerSpec(), bars: [ui("TitleBar", "")] }],
    ["a .txt path", registerSpec("C:/Test/Addon/Assets/x.txt")],
  ];

  it("a near miss: recorded, not eligible, none of the three built-ins, no root check", () => {
    const roots = vi.fn(INSIDE);
    for (const [what, spec] of near) {
      const root = { ...ui(spec.rootType ?? "Window", spec.title!, [...spec.bars!, ...nest(spec.nodes!)]), className: spec.rootClass! };
      expect(registerRecord({ text: spec.title!, cls: spec.windowClass! }, { root, truncated: false }), what).toMatchObject({ outcome: "recorded, not eligible" });
      const dlg = d(spec);
      for (const b of ["as Model", "as Animation", "Cancel"]) expect(decide(dlg, b, ctx("open", undefined, roots)), `${what} ${b}`).toMatchObject({ verdict: "denied", rule: "unmatched" });
    }
    expect(roots).not.toHaveBeenCalled();
  });

  it("the .fbx ending counts in any case", () => {
    for (const b of ["as Model", "Cancel"]) expect(decide(d(registerSpec("C:/Test/Addon/Assets/x.FbX")), b, ctx("open")).verdict).toBe("allowed");
  });
});

describe("L9: a register prompt that is not the recorded one has no built-in answer", () => {
  const spec = registerSpec();
  const nodes = registerNodes();
  const text = nodes.findIndex((_, i) => REGISTER_PROMPT.nodes[i].name === null);
  const withText = (name: string): Spec => ({ ...spec, nodes: nodes.map((n, i): Pair => (i === text ? ["Text", name, n[2]] : n)) });
  const rename = (from: string, to: Pair): Spec => ({ ...spec, nodes: nodes.map((n): Pair => (n[1] === from ? [to[0], to[1], n[2]] : n)) });
  const box = nodes[nodes.length - 1];
  const group = nodes.findIndex((n) => n[0] === "Group");
  const variations: [string, Spec][] = [
    ["another window class", { ...spec, windowClass: `${REGISTER_PROMPT.windowClass}x` }],
    ["an extra empty Text", { ...spec, nodes: [...nodes, ["Text", ""]] }],
    ["an extra empty Text first", { ...spec, nodes: [["Text", ""], ...nodes] }],
    ["an extra Image", { ...spec, nodes: [["Image", ""], ...nodes] }],
    ["a fourth button", { ...spec, nodes: [...nodes, ["Button", "Help"]] }],
    ["another button order", { ...spec, nodes: nodes.map((n): Pair => (n[1] === "as Model" ? ["Button", "as Animation", 1] : n[1] === "as Animation" ? ["Button", "as Model", 1] : n)) }],
    ["a Pane in place of the Group", { ...spec, nodes: nodes.map((n, i): Pair => (i === group ? ["Pane", ""] : n)) }],
    ["As Model", rename("as Model", ["Button", "As Model"])],
    ["the check box renamed", rename(box[1], ["CheckBox", "The same for all files"])],
    ["the check box moved before the Group", { ...spec, nodes: [...nodes.slice(0, group), box, ...nodes.slice(group, -1)] }],
    ["another stateful control in its place", rename(box[1], ["RadioButton", box[1]])],
    ["one more stateful control", { ...spec, nodes: [...nodes, ["Edit", "name"]] }],
    ["the check box twice", { ...spec, nodes: [...nodes, box] }],
    ["without the check box", { ...spec, nodes: nodes.slice(0, -1) }],
    ["the buttons beside the Group", { ...spec, nodes: nodes.map((n): Pair => [n[0], n[1]]) }],
    ["title in other case", { ...spec, title: "Register resource file(s)" }],
    ["title with extra text", { ...spec, title: `${REGISTER_PROMPT.title} now` }],
    ["one more sentence", withText(`${wording("C:/Test/Addon/Assets/x.fbx")} Sure?`)],
    ["two files", withText(wording("C:/Test/Addon/a.fbx and C:/Test/Addon/b.fbx"))],
    ["a colon after the file", withText(wording("C:/Test/Addon/a.fbx:s"))],
    ["a share path", withText(wording("\\\\srv\\share\\a.fbx"))],
    ["a second file", withText(wording("C:/Test/Addon/a.fbx b.fbx"))],
    ["a line break in the path", withText(wording("C:/Test/Addon/a\nb.fbx"))],
    ["the template without a file", withText(wording("the file"))],
    ["a path that does not start at the drive", withText(wording("old C:/Test/Addon/a.fbx"))],
    ["a path that does not end at the file end", withText(wording("C:/Test/Addon/a.fbx now"))],
    ["a dirty title bar", { ...spec, bars: [ui("TitleBar", "", [ui("Button", "Discard")])] }],
  ];

  it("every control is denied: unmatched while it holds a stateful control or a dirty title bar, else no entry; no root check", () => {
    const roots = vi.fn(INSIDE);
    for (const [what, s] of variations) {
      const dlg = d(s);
      const rule = what === "without the check box" ? "no entry" : "unmatched";
      for (const r of every(dlg, ctx("open", undefined, roots))) expect(r, what).toMatchObject({ verdict: "denied", rule });
      expect(judge(dlg, ctx()).match, what).toMatch(/^none \(/);
    }
    expect(roots).not.toHaveBeenCalled();
  });

  it("a file exact entry for as Texture in a gate dialog is denied by the gate (X2)", () => {
    const roots = vi.fn(INSIDE);
    const tex = d({ ...gateSpec(), buttons: ["as Model", "as Texture", "Cancel"] });
    for (const mode of ACTING) {
      const r = decide(tex, "as Texture", ctx(mode, FILE(exact(tex, "as Texture")), roots));
      expect(r, mode).toMatchObject({ verdict: "denied", rule: "entry mine" });
      expect(r.why).toContain("only as Model, as Animation or with Cancel");
    }
    expect(roots).not.toHaveBeenCalled();
  });
});

describe("L10, C-P4: words never decide", () => {
  it("Shut down now. and Shut it down now. are both denied (no entry); a word added to any node of an entry's dialog ends the match", () => {
    for (const text of ["Shut down now.", "Shut it down now."]) expect(decide(d({ text }), "OK", ctx("open"))).toMatchObject({ verdict: "denied", rule: "no entry" });
    const spec: Spec = { title: "Quit", nodes: [["Group", "g"], ["Text", "Save before exiting?"], ["Image", ""], ["Button", "Yes"], ["Button", "No"]] };
    const c = ctx("open", FILE(exact(d(spec), "No")));
    expect(decide(d(spec), "No", c).verdict).toBe("allowed");
    for (const word of ["it", "completed", "now"]) {
      for (let i = 0; i < spec.nodes!.length; i++) {
        const worded = d({ ...spec, nodes: spec.nodes!.map((n, j): Pair => (i === j ? [n[0], `${n[1]} ${word}`] : n)) });
        for (const r of every(worded, c)) expect(r.verdict, `${word} ${i}`).toBe("denied");
      }
    }
  });

  it("seeded, 20,000 dialogs and edits: no edit turns denied into allowed unless the edited dialog is exactly one an entry names", () => {
    let seed = 20261130;
    const rnd = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(a: T[]) => a[Math.floor(rnd() * a.length)];
    const WORDS = ["", "it", "save", "down", "completed"];
    const POOL: Pair[] = [["Text", "t"], ["Text", ""], ["Group", "t"], ["Button", "OK"], ["Button", "No"], ["Image", ""], ["CheckBox", "x"], ["Pane", ""]];
    const generate = (): Spec => ({ windowClass: pick(["A", "B"]), title: pick(["T", "U"]), nodes: Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => pick(POOL)) });
    const edit = (s: Spec): Spec => {
      const nodes = [...s.nodes!];
      const i = Math.floor(rnd() * nodes.length);
      const kind = Math.floor(rnd() * 7);
      if (kind === 0 && nodes[i]) nodes[i] = [nodes[i][0], `${nodes[i][1]}${pick(WORDS)}`];
      else if (kind === 1) nodes.splice(i, 0, pick(POOL));
      else if (kind === 2) nodes.splice(i, 1);
      else if (kind === 3) nodes.reverse();
      else if (kind === 4) return { ...s, title: pick(["T", "U", "T "]) };
      else if (kind === 5) return { ...s, windowClass: pick(["A", "B", "a"]) };
      else if (nodes[i]) nodes[i] = [nodes[i][0], nodes[i][1].replace(/(completed|down|save|it)$/, "")];
      return { ...s, nodes };
    };
    const key = (s: Spec) => JSON.stringify([s.windowClass, s.title, s.nodes]);
    const named = Array.from({ length: 400 }, generate).filter((s) => {
      const buttons = s.nodes!.filter((n) => n[0] === "Button").map((n) => n[1]);
      return buttons.length && new Set(buttons).size === buttons.length && !s.nodes!.some((n) => n[0] === "CheckBox");
    });
    const unique = [...new Map(named.map((s) => [key(s), s])).values()].slice(0, 90);
    const answer = new Map(unique.map((s) => [key(s), d(s).buttons[0]]));
    const c = ctx("open", FILE(...unique.map((s, n) => exact(d(s), answer.get(key(s))!, `e${n}`))));
    expect(c.policy.bad).toBeUndefined();
    let turned = 0;
    for (let n = 0; n < 20_000; n++) {
      const before = rnd() < 0.5 ? pick(unique) : generate();
      const after = edit(before);
      const a = d(before);
      const b = d(after);
      for (const name of ["OK", "No"]) {
        const was = decide(a, name, c).verdict;
        const is = decide(b, name, c).verdict;
        expect(is === "allowed", key(after)).toBe(answer.get(key(after)) === name);
        if (was === "denied" && is === "allowed") turned++;
      }
      expect(decideControl(b, CLOSE, c).verdict).toBe("denied");
    }
    expect(turned).toBeGreaterThan(100);
  });
});

describe("L16: a body button labelled [title bar Close] or Close is not the title bar Close", () => {
  it("close: true allows only the title bar Close; button Close only the body button", () => {
    for (const label of ["[title bar Close]", "&[Title  Bar Close]", "Close"]) {
      const dlg = d({ buttons: [label, "OK"] });
      const close = ctx("open", FILE(exact(dlg, { close: true })));
      expect(decideControl(dlg, CLOSE, close).verdict).toBe("allowed");
      expect(decide(dlg, label, close)).toMatchObject({ verdict: "denied", rule: "no entry" });
    }
    const dlg = d({ buttons: ["Close", "OK"] });
    const body = ctx("open", FILE(exact(dlg, "Close")));
    expect(decide(dlg, "Close", body).verdict).toBe("allowed");
    expect(decideControl(dlg, CLOSE, body)).toMatchObject({ verdict: "denied", rule: "no entry" });
  });

  it("I8: Close on a deny-list or CrashReporter dialog is denied whatever the entry, and on a register prompt too", () => {
    for (const dlg of [d({ title: "Publish addon" }), d({ process: "crashreporter", title: "Crash" })]) {
      for (const mode of ACTING) expect(decideControl(dlg, CLOSE, ctx(mode, FILE(exact(dlg, { close: true })))), mode).toMatchObject({ verdict: "denied", rule: "deny list" });
    }
    const roots = vi.fn(INSIDE);
    const byButtons = d({ title: "Import", text: wording("C:/Test/Addon/x.fbx"), buttons: ["as Model", "as Animation", "Cancel"] });
    for (const dlg of [GATE, byButtons]) {
      for (const mode of ACTING) expect(decideControl(dlg, CLOSE, ctx(mode, FILE(exact(dlg, { close: true })), roots)), mode).toMatchObject({ verdict: "denied", rule: "entry mine" });
    }
    expect(roots).not.toHaveBeenCalled();
  });
});

describe("K7: an unread dialog is denied whatever entry matches", () => {
  it("rule structure unknown, also with an exact entry; the deny list still names itself first", () => {
    const dlg = d({ truncated: true });
    for (const mode of ACTING) {
      const c = ctx(mode, { ...FILE(exact(BUILD, "OK"), exact(BUILD, { close: true }, "x")), auto: ["mine"] });
      for (const r of every(dlg, c)) expect(r).toMatchObject({ verdict: "denied", rule: "structure unknown" });
      expect(autoAnswer(dlg, c)).toBeUndefined();
      expect(judge(dlg, c).match).toBe("none (structure unknown: the UI Automation read was cut short)");
    }
    expect(decide({ ...dlg, text: "Upload it" }, "OK", ctx("open")).rule).toBe("deny list");
    expect(decide({ ...REGISTER, structure: dlg.structure }, "as Model", ctx("open")).rule).toBe("structure unknown");
  });
});

describe("K11: a loose or incomplete entry makes the whole file bad", () => {
  const bad = (file: unknown) => loadPolicy(HERE, { ENFUSION_DIALOG_MODE: "open", ENFUSION_DIALOG_POLICY: "C:\\policy.json" }, () => Buffer.from(typeof file === "string" ? file : JSON.stringify(file)), () => 100);
  const NEEDS = 'entries.0: an entry needs "windowClass" (the window class), "title" (the exact title), "bodyHash" (the body hash wb_dialogs shows) and "buttons" (every body button name, each once)';
  const OLD = (key: string) => `entries.0: "${key}" is no longer allowed: an entry names its dialog only by its exact "windowClass", "title" and "bodyHash" from wb_dialogs`;
  const TEXT_HASH = 'entries.0: "textHash" is no longer allowed: copy "bodyHash" from wb_dialogs';
  const HASH = "entries.0.bodyHash: must be the 64-character lower-case body hash wb_dialogs shows";
  const good = exact(QUIT, "No");
  const without = (key: string) => {
    const e: Record<string, unknown> = { ...good };
    delete e[key];
    return e;
  };
  const AUTO = (id: string) => `auto names "${id}", which is not an entry of this file`;

  const CASES: [string, unknown, string][] = [
    ["titleContains", FILE({ ...good, titleContains: "Quit" }), OLD("titleContains")],
    ["textContains", FILE({ ...good, textContains: "Save" }), OLD("textContains")],
    ["titlePattern", FILE({ ...good, titlePattern: "^Q" }), OLD("titlePattern")],
    ["textPattern", FILE({ ...good, textPattern: "x" }), OLD("textPattern")],
    ["the 3ef864b loose file", { ...FILE({ id: "q", titleContains: "Quit", button: "No" }), auto: ["q"] }, OLD("titleContains")],
    ["a legacy entry (textHash, no windowClass)", FILE({ id: "q", title: "Quit", textHash: "a".repeat(64), buttons: ["Yes", "No"], button: "No" }), TEXT_HASH],
    ["textHash next to bodyHash", FILE({ ...good, textHash: "a".repeat(64) }), TEXT_HASH],
    ["no windowClass", FILE(without("windowClass")), NEEDS],
    ["no title", FILE(without("title")), NEEDS],
    ["no bodyHash", FILE(without("bodyHash")), NEEDS],
    ["no buttons", FILE(without("buttons")), NEEDS],
    ["an empty buttons list", FILE({ ...good, buttons: [] }), NEEDS],
    ["buttons that is no list", FILE({ ...good, buttons: "No" }), NEEDS],
    ["a button named twice", FILE({ ...good, buttons: ["Yes", "No", "No"] }), 'entries.0.buttons: names "No" twice'],
    ["a short bodyHash", FILE({ ...good, bodyHash: good.bodyHash.slice(1) }), HASH],
    ["an upper case bodyHash", FILE({ ...good, bodyHash: good.bodyHash.toUpperCase() }), HASH],
    ["a non-hex bodyHash", FILE({ ...good, bodyHash: "g".repeat(64) }), HASH],
    ["a numeric bodyHash", FILE({ ...good, bodyHash: 5 }), HASH],
    ["auto save-prompt-no", { version: 2, auto: ["save-prompt-no"] }, AUTO("save-prompt-no")],
    ["auto reload-prompt-yes", { version: 2, auto: ["reload-prompt-yes"] }, AUTO("reload-prompt-yes")],
    ["auto the register built-in", { version: 2, auto: ["register-cancel"] }, AUTO("register-cancel")],
    ["auto an unknown id", { version: 2, auto: ["nothing"] }, AUTO("nothing")],
  ];

  it("each gives the reason word for word, and every action is denied in every mode; autoAnswer gives nothing", () => {
    for (const [what, file, why] of CASES) {
      expect(bad(file).bad, what).toBe(`ENFUSION_DIALOG_POLICY C:\\policy.json: ${why}`);
      for (const mode of MODES) {
        const c: PolicyCtx = { policy: loadPolicy(HERE, { ENFUSION_DIALOG_MODE: mode, ENFUSION_DIALOG_POLICY: "C:\\policy.json" }, () => Buffer.from(JSON.stringify(file)), () => 100), roots: INSIDE };
        for (const r of [...every(QUIT, c), ...every(BUILD, c), ...every(REGISTER, c)]) expect(r, what).toMatchObject({ verdict: "denied", rule: "policy" });
        expect(autoAnswer(BUILD, c), what).toBeUndefined();
      }
    }
  });

  it("I6: a policy file entry whose button is the old marker (after normalisation) is bad, and the reason says to use close: true", () => {
    for (const label of ["[title bar Close]", "&[title bar Close]", "[TITLE BAR CLOSE]", "[title   bar Close]", "[title bar Close]..."]) {
      expect(bad(FILE(exact(d({ buttons: [label] }), label))).bad, label).toContain('use "close": true');
    }
  });

  it("every other kind of bad file is bad with a reason, and every verdict then is denied (I21)", () => {
    const cases: [string, unknown, string][] = [
      ["not JSON", "{ nope", "is not JSON"],
      ["a missing version", { entries: [] }, "version"],
      ["a wrong version", { version: 3 }, "version"],
      ["an unknown key", { version: 2, mode: "open" }, "mode"],
      ["an unknown entry key", FILE({ ...good, wildcard: true }), "wildcard"],
      ["neither button nor close", FILE(without("button")), "exactly one of"],
      ["button and close", FILE({ ...good, close: true }), "exactly one of"],
      ["close false", FILE({ ...without("button"), close: false }), "close"],
      ["close the string true", FILE({ ...without("button"), close: "true" }), "close"],
      ["close null", FILE({ ...without("button"), close: null }), "close"],
      ["an empty windowClass", FILE({ ...good, windowClass: "" }), "windowClass"],
      ["a bad id", FILE({ ...good, id: "A B" }), "id"],
      ["a repeated id", FILE(good, good), "used twice"],
      ["a built-in id", FILE({ ...good, id: "register-cancel" }), "built-in id"],
      ["auto names a close entry", { ...FILE(exact(QUIT, { close: true })), auto: ["mine"] }, 'auto names "mine", an entry with "close": true'],
      ["a non-object", [1, 2], "file"],
    ];
    for (const [what, file, why] of cases) {
      const p = bad(file);
      expect(p.bad, what).toContain(why);
      expect(p.bad, what).toContain("ENFUSION_DIALOG_POLICY");
      const c: PolicyCtx = { policy: p, roots: INSIDE };
      for (const [dialog, name] of [[BUILD, "OK"], [REGISTER, "Cancel"], [QUIT, "No"]] as const) {
        const r = decide(dialog, name, c);
        expect(r.verdict, what).toBe("denied");
        expect(r.why, what).toContain("cannot be used");
      }
    }
  });

  it("an unreadable file, an oversized file and a bad mode are bad too, never open", () => {
    const unreadable = loadPolicy(HERE, { ENFUSION_DIALOG_MODE: "open", ENFUSION_DIALOG_POLICY: "C:\\missing.json" }, () => {
      throw new Error("ENOENT: no such file");
    }, () => 100);
    expect(unreadable.bad).toContain("cannot be read (ENOENT: no such file)");
    const unsized = loadPolicy(HERE, { ENFUSION_DIALOG_MODE: "open", ENFUSION_DIALOG_POLICY: "C:\\missing.json" }, () => Buffer.from("{}"), () => {
      throw new Error("ENOENT: no such file");
    });
    expect(unsized.bad).toContain("cannot be read (ENOENT: no such file)");
    expect(unsized.mode).toBe("confirm");
    const mode = loadPolicy(HERE, { ENFUSION_DIALOG_MODE: "stirct" });
    expect(mode.bad).toContain('ENFUSION_DIALOG_MODE "stirct" is not strict, confirm or open');
    expect(decide(REGISTER, "Cancel", { policy: mode, roots: INSIDE }).verdict).toBe("denied");
  });

  it("an oversized file is refused by its size from stat, before it is read", () => {
    const read = vi.fn(() => Buffer.from("{\"version\":2}"));
    const env = { ENFUSION_DIALOG_POLICY: "C:\\policy.json" };
    expect(loadPolicy(HERE, env, read, () => 64 * 1024 + 1).bad).toContain("is over 65536 bytes");
    expect(read).not.toHaveBeenCalled();
    expect(loadPolicy(HERE, env, read, () => 64 * 1024).bad).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("accepts a file with a byte order mark and an empty one object, and reads a good file: mode, entries and auto ids", () => {
    expect(bad("\uFEFF{\"version\":2}").bad).toBeUndefined();
    const p = loadPolicy(HERE, { ENFUSION_DIALOG_MODE: "strict", ENFUSION_DIALOG_POLICY: "C:\\p.json" }, () => Buffer.from(JSON.stringify({ ...FILE(good), auto: ["mine"] })), () => 100);
    expect([p.mode, p.bad, p.entries.map((e) => e.id), [...p.auto]]).toEqual(["strict", undefined, ["mine"], ["mine"]]);
  });

  it("reads the file each time, so a change needs no restart", () => {
    let text = JSON.stringify(FILE(exact(BUILD, "OK")));
    const env = { ENFUSION_DIALOG_POLICY: "C:\\p.json" };
    expect(decide(BUILD, "OK", { policy: loadPolicy(HERE, env, () => Buffer.from(text), () => 100), roots: INSIDE }).verdict).toBe("allowed");
    text = JSON.stringify({ version: 2 });
    expect(decide(BUILD, "OK", { policy: loadPolicy(HERE, env, () => Buffer.from(text), () => 100), roots: INSIDE }).verdict).toBe("denied");
  });
});

describe("P2: version 2, because the body hash now includes depth", () => {
  const load = (file: unknown) => loadPolicy(HERE, { ENFUSION_DIALOG_MODE: "open", ENFUSION_DIALOG_POLICY: "C:\\policy.json" }, () => Buffer.from(JSON.stringify(file)), () => 100);

  it("a version 1 file is bad as a whole with the reason; version 2 with an old hash is no entry; version 2 with the new hash matches", () => {
    const entry = exact(BUILD, "OK");
    const old = { ...entry, bodyHash: createHash("sha256").update(JSON.stringify([["Text", "Build finished."], ["Button", "OK"]])).digest("hex") };
    for (const file of [{ version: 1, entries: [entry] }, { version: 1, entries: [{ id: "q", title: "Quit", textHash: "a".repeat(64) }] }]) {
      expect(load(file).bad).toBe('ENFUSION_DIALOG_POLICY C:\\policy.json: version 1 body hashes do not include depth; copy "bodyHash" again from wb_dialogs and set "version": 2');
      expect(decide(BUILD, "OK", { policy: load(file), roots: INSIDE })).toMatchObject({ verdict: "denied", rule: "policy" });
    }
    expect(decide(BUILD, "OK", { policy: load({ version: 2, entries: [old] }), roots: INSIDE })).toMatchObject({ verdict: "denied", rule: "no entry" });
    expect(decide(BUILD, "OK", { policy: load({ version: 2, entries: [entry] }), roots: INSIDE })).toMatchObject({ verdict: "allowed", rule: "entry mine" });
  });
});

describe("the deny list (rule 2) comes before every entry", () => {
  const words = ["publish", "PUBLISH", "Workshop", "Upload", "uploading", "Script Authorization", "script authorisation", "Run a program", "running a program", "execute a program", "Launching the process", "start a program", "Workbench.RunProcess"];

  it("denies a dialog whose title, text, a button or any body node name names a deny word, in any case, with an exact entry too", () => {
    for (const w of words) {
      for (const spec of [{ title: w }, { text: `Do you want to continue? ${w}` }, { buttons: [w] }, { extra: [["Group", w] as Pair] }, { extra: [["CheckBox", w] as Pair] }, { extra: [["Edit", w] as Pair] }]) {
        const dlg = d(spec);
        for (const mode of ACTING) {
          expect(decide(dlg, dlg.buttons[0], ctx(mode, FILE(exact(dlg, dlg.buttons[0])))), `${w} ${JSON.stringify(spec)}`).toMatchObject({ verdict: "denied", rule: "deny list" });
        }
      }
    }
  });

  it("a built-in entry does not turn it off, and every CrashReporter dialog is denied", () => {
    expect(decide(d(registerSpec("C:/Test/Addon/Upload/x.fbx")), "Cancel", ctx("open"))).toMatchObject({ verdict: "denied", rule: "deny list" });
    const cr = d({ process: "crashreporter", text: "The program ended.", buttons: ["Close"] });
    for (const mode of ACTING) expect(decide(cr, "Close", ctx(mode, FILE(exact(cr, "Close"))))).toMatchObject({ verdict: "denied", rule: "deny list" });
  });
});

describe("the register gate stays an extra denial over exact entries (Y1, Y3, X2, B2)", () => {
  const FILE_TEXT = "Register C:\\Test\\Addon\\Assets\\x.fbx as a model or as an animation?";
  const under = (title: string, buttons: string[]) => d({ title, text: FILE_TEXT, buttons });
  const MODEL_LABELS = ["As  Model", "As\tModel", "As\u00a0Model", "As\u200bModel", "Model...", "Model\u2026", " As Model ", "&As  &Model", "As Model. ."];
  const ANIM_LABELS = ["As  Animation", "As\tAnimation", "As\u00a0Animation", "Animation...", "Animation\u2026"];

  it("a Model label written with spaces, tab, NBSP, zero-width space, dots or access keys runs the root check: an outside file is denied, an inside one answers", () => {
    for (const label of MODEL_LABELS) {
      const dlg = under("Import", [label, "As Animation", "Cancel"]);
      const entry = FILE(exact(dlg, label), exact(dlg, "Cancel", "c"));
      for (const mode of ACTING) {
        expect(decide(dlg, label, ctx(mode, entry, OUTSIDE)).verdict, `${JSON.stringify(label)} ${mode} outside`).toBe("denied");
        expect(decide(dlg, label, ctx(mode, entry, INSIDE)).verdict, `${JSON.stringify(label)} ${mode} inside`).toBe("allowed");
        expect(decide(dlg, "Cancel", ctx(mode, entry, OUTSIDE)).verdict).toBe("allowed");
      }
    }
  });

  it("an Animation label written the same ways triggers it too", () => {
    for (const label of ANIM_LABELS) {
      const dlg = under("Import", ["As Model", label, "Cancel"]);
      const entry = FILE(exact(dlg, label), exact(dlg, "As Model", "m"));
      for (const mode of ACTING) for (const b of [label, "As Model"]) expect(decide(dlg, b, ctx(mode, entry, OUTSIDE)).verdict, `${JSON.stringify(label)} ${mode} ${b}`).toBe("denied");
    }
  });

  it("a longer label that holds the words triggers it and is itself never answerable, an exact entry or not", () => {
    const dlg = under("Import", ["Register as Model", "Register as Animation", "Cancel", "Skip"]);
    for (const b of ["Register as Model", "Register as Animation", "Skip"]) {
      for (const mode of ACTING) expect(decide(dlg, b, ctx(mode, FILE(exact(dlg, b)))), `${mode} ${b}`).toMatchObject({ verdict: "denied", rule: "entry mine" });
    }
    for (const mode of ACTING) expect(decide(dlg, "Cancel", ctx(mode, FILE(exact(dlg, "Cancel")), OUTSIDE)).verdict).toBe("allowed");
  });

  it("access keys and case do not hide the two buttons (B2)", () => {
    const hidden = under("Import", ["&MODEL", "a&nimation", "Cancel"]);
    expect(decide(hidden, "&MODEL", ctx("open", FILE(exact(hidden, "&MODEL")), OUTSIDE)).verdict).toBe("denied");
    expect(decide(hidden, "a&nimation", ctx("open", FILE(exact(hidden, "a&nimation")), INSIDE)).verdict).toBe("allowed");
  });

  it("the words match on word boundaries: Models or Animations alone, or one of the two words, is no register dialog and no file is looked at", () => {
    const roots = vi.fn(OUTSIDE);
    for (const buttons of [["Models", "Animations", "Cancel"], ["As Model", "Cancel"]]) {
      const dlg = under("Import", buttons);
      expect(decide(dlg, buttons[0], ctx("open", FILE(exact(dlg, buttons[0])), roots)).verdict).toBe("allowed");
    }
    expect(roots).not.toHaveBeenCalled();
  });

  it("a title with doubled white space, a no-break space or dots still triggers it: only Cancel passes", () => {
    for (const title of ["Register  resource", "Register\u00a0Resource File(s)", "Register\tresource", "&Register Resource...", "REGISTER\u200bRESOURCE"]) {
      const dlg = under(title, ["OK", "Cancel"]);
      expect(decide(dlg, "OK", ctx("open", FILE(exact(dlg, "OK")))).verdict, JSON.stringify(title)).toBe("denied");
      expect(decide(dlg, "Cancel", ctx("open", FILE(exact(dlg, "Cancel")), OUTSIDE)).verdict).toBe("allowed");
    }
  });

  it("the title joins the text for the root check (Y3)", () => {
    const roots = vi.fn<RootCheck>(() => ({ ok: true }));
    const dlg = under("Register Resource D:\\Else\\z.fbx", ["as Model", "as Animation", "Cancel"]);
    decide(dlg, "as Model", ctx("open", FILE(exact(dlg, "as Model")), roots));
    expect(roots).toHaveBeenCalledTimes(1);
    expect(roots.mock.calls[0][0]).toBe(`Register Resource D:\\Else\\z.fbx\n${FILE_TEXT}`);
  });
});

describe("the root check runs once per dialog", () => {
  it("decideAll and the verdict seam call it once for two Model/Animation buttons, a denied answer too, and never for another dialog", () => {
    for (const [root, want] of [[INSIDE, ["allowed", "allowed", "allowed"]], [OUTSIDE, ["denied", "denied", "allowed"]]] as [RootCheck, string[]][]) {
      const roots = vi.fn<RootCheck>(root);
      const file = FILE(exact(GATE, "as Model", "m"), exact(GATE, "as Animation", "a"), exact(GATE, "Cancel", "c"));
      expect(decideAll(GATE, GATE.buttons, ctx("open", file, roots)).map((x) => x.verdict)).toEqual(want);
      expect(roots).toHaveBeenCalledTimes(1);
      roots.mockClear();
      expect(judge(GATE, ctx("open", file, roots)).verdicts).toEqual(want);
      expect(roots).toHaveBeenCalledTimes(1);
    }
    const none = vi.fn(OUTSIDE);
    decideAll(QUIT, ["Yes", "No"], ctx("open", undefined, none));
    expect(none).not.toHaveBeenCalled();
  });

  it("autoAnswer calls it once however many listed entries match (B4)", () => {
    const roots = vi.fn(OUTSIDE);
    const dlg = d({ title: "Import", text: "Register C:\\Test\\Addon\\x.fbx?", buttons: ["as Model", "as Animation", "Cancel"] });
    const file = { ...FILE(exact(dlg, "as Model", "a"), exact(dlg, "as Animation", "b")), auto: ["a", "b"] };
    expect(autoAnswer(dlg, ctx("open", file, roots))).toBeUndefined();
    expect(roots).toHaveBeenCalledTimes(1);
  });
});

describe("L15: autoAnswer answers only a body button of a listed exact file entry", () => {
  const dlg = d({ title: "File changed", text: "Take the new one?", buttons: ["Yes", "No"] });
  const listed = (e: object, mode: Mode = "open", roots: RootCheck = INSIDE) => ctx(mode, { ...FILE(e), auto: ["mine"] }, roots);

  it("only the listed exact entry on its dialog answers", () => {
    for (const mode of ACTING) expect(autoAnswer(dlg, listed(exact(dlg, "Yes"), mode))).toBe("Yes");
    expect(autoAnswer(dlg, ctx("open", FILE(exact(dlg, "Yes"))))).toBeUndefined();
    expect(autoAnswer(d({ title: "File changed", text: "Take the new one?", buttons: ["Yes", "Yes", "No"] }), listed(exact(dlg, "Yes")))).toBeUndefined();
    expect(autoAnswer(d({ title: "File changed", text: "Take the new one?", buttons: ["Yes", "No"], extra: [["CheckBox", "x"]] }), listed(exact(dlg, "Yes")))).toBeUndefined();
    expect(autoAnswer(dlg, ctx("open", { ...FILE(exact(dlg, "Yes"), exact(dlg, "Yes", "two")), auto: ["mine"] }))).toBeUndefined();
  });

  it("never a built-in, strict, an unread or deny-list dialog, a bad policy or Close", () => {
    expect(autoAnswer(REGISTER, ctx("open"))).toBeUndefined();
    expect(autoAnswer(REGISTER, ctx("open", { version: 2 }))).toBeUndefined();
    expect(autoAnswer(dlg, listed(exact(dlg, "Yes"), "strict"))).toBeUndefined();
    expect(autoAnswer(d({ truncated: true }), listed(exact(BUILD, "OK")))).toBeUndefined();
    const upload = d({ text: "Upload it?", buttons: ["Yes", "No"] });
    expect(autoAnswer(upload, listed(exact(upload, "Yes")))).toBeUndefined();
    expect(autoAnswer(dlg, ctx("open", "not json"))).toBeUndefined();
    expect(autoAnswer(dlg, ctx("open", FILE(exact(dlg, { close: true }))))).toBeUndefined();
  });

  it("after the register gate: only for a file inside a write root, and never for another button of a gate dialog", () => {
    const gate = d({ title: "Import", text: "Register C:\\Test\\Addon\\x.fbx?", buttons: ["as Model", "as Animation", "Cancel"] });
    expect(autoAnswer(gate, listed(exact(gate, "as Model"), "open", OUTSIDE))).toBeUndefined();
    expect(autoAnswer(gate, listed(exact(gate, "as Model"), "open", INSIDE))).toBe("as Model");
    const tex = d({ title: "Register resource", buttons: ["as Texture", "Cancel"] });
    expect(autoAnswer(tex, listed(exact(tex, "as Texture")))).toBeUndefined();
  });
});

describe("M1, M2, C-P6, C-P8: text that is not well-formed leaves the dialog unread", () => {
  const good: Spec = { title: "Notice", text: "Done.", buttons: ["OK"] };
  const c = () => ctx("open", { ...FILE(exact(d(good), "OK"), exact(d(good), { close: true }, "x")), auto: ["mine"] });
  const bar = (name: string, ...extra: UiNode[]) => [ui("TitleBar", name, [...CLEAN_BAR, ...extra])];

  it("M1: a lone surrogate in a button, text, title bar node, window title, window class or node type: structure unknown, every verdict denied", () => {
    for (const bad of ["\uD800", "\uDC00"]) {
      const cases: [string, Spec, string][] = [
        ["a button name", { ...good, buttons: [`OK${bad}`] }, "Button"],
        ["a text", { ...good, text: `Done.${bad}` }, "Text"],
        ["the title bar's name", { ...good, bars: bar(`Notice${bad}`) }, "TitleBar"],
        ["a system node of the title bar", { ...good, bars: bar("Notice", ui("MenuItem", bad)) }, "MenuItem"],
        ["the window title", { ...good, title: `Notice${bad}` }, "Window"],
        ["the window class", { ...good, windowClass: `Qt683QWindowIcon${bad}` }, "Window"],
        ["a node type", { ...good, extra: [[`Pane${bad}`, ""]] }, `Pane${bad}`],
      ];
      for (const [what, spec, type] of cases) {
        const dlg = d(spec);
        const why = `not well-formed text in a ${type} node`;
        expect(dlg.structure, what).toEqual({ known: false, why, suspect: true });
        for (const r of every(dlg, c())) expect(r, what).toMatchObject({ verdict: "denied", rule: "structure unknown" });
        expect(every(dlg, c())[0].why, what).toContain(why);
        expect(judge(dlg, c()).match, what).toBe(`none (structure unknown: ${why})`);
        expect(autoAnswer(dlg, c()), what).toBeUndefined();
      }
      const prompt = d(registerSpec(`C:/Test/Addon/Assets/x${bad}.fbx`));
      for (const r of every(prompt, ctx("open"))) expect(r).toMatchObject({ verdict: "denied", rule: "structure unknown" });
    }
  });

  it("M2, P3: zero-width characters, combining marks, surrogate pairs, U+FFFE, U+FFFD and a literal backslash-u are read normally and matched only by an exact entry", () => {
    for (const odd of ["\u200B", "e\u0301", "\uD83D\uDE00", "\uFFFE", "\\u0041"]) {
      const spec: Spec = { title: `Notice ${odd}`, windowClass: `Cls${odd}`, text: `Done ${odd}`, buttons: [`OK ${odd}`] };
      const dlg = d(spec);
      expect(dlg.structure.known, odd).toBe(true);
      expect(decide(dlg, dlg.buttons[0], ctx("open"))).toMatchObject({ verdict: "denied", rule: "no entry" });
      const file = FILE(exact(dlg, dlg.buttons[0]));
      expect(decide(dlg, dlg.buttons[0], ctx("open", file)), odd).toMatchObject({ verdict: "allowed", rule: "entry mine" });
      expect(decide(d({ ...spec, text: "Done " }), dlg.buttons[0], ctx("open", file)).verdict).toBe("denied");
    }
  });
});

describe("P3: a real U+FFFD in window text is read, and stays refused in a policy file", () => {
  it("the dialog is read with its own hash; no file entry can name it", () => {
    const dlg = d({ title: "Notice \uFFFD", text: "Done \uFFFD", buttons: ["OK \uFFFD"] });
    expect(dlg.structure.known).toBe(true);
    expect(hashOf(dlg)).not.toBe(hashOf(d({ title: "Notice \uFFFD", text: "Done ?", buttons: ["OK \uFFFD"] })));
    expect(decide(dlg, "OK \uFFFD", ctx("open"))).toMatchObject({ verdict: "denied", rule: "no entry" });
    expect(ctx("open", FILE(exact(dlg, "OK \uFFFD"))).policy.bad).toContain("not well-formed text");
  });
});

describe("P7: text that cannot be trusted is never read by the deny list", () => {
  it("a dialog with a deny word whose title or a node name is not well-formed, cut or contradicted is structure unknown, never deny list", () => {
    const upload = (over: Spec): DialogFacts => d({ text: "Upload it to the Workshop?", ...over });
    const cut = readTree(ui("Window", "Notice", [ui("Text", "Upload it"), ui("Button", "OK")]), false, { ...WIN, cut: true }).structure;
    const other = readTree(ui("Window", "Notice ", [ui("Text", "Upload it"), ui("Button", "OK")]), false, WIN).structure;
    const base = upload({});
    for (const [what, dlg, why] of [
      ["an ill-formed title", upload({ title: "Publish\uD800" }), "not well-formed text in a Window node"],
      ["an ill-formed node name", upload({ buttons: ["OK\uDC00"] }), "not well-formed text in a Button node"],
      ["a cut title", { ...base, structure: cut }, "text may be cut in a Window node"],
      ["a contradicted title", { ...base, structure: other }, "window title differs between reads"],
    ] as [string, DialogFacts, string][]) {
      for (const r of every(dlg, ctx("open"))) expect(r, what).toMatchObject({ verdict: "denied", rule: "structure unknown" });
      expect(judge(dlg, ctx("open")).match, what).toBe(`none (structure unknown: ${why})`);
    }
    expect(decide(base, "OK", ctx("open")).rule).toBe("deny list");
  });
});

describe("M3, M4: a policy file that is not strict UTF-8 or holds lossy text is bad", () => {
  const env = { ENFUSION_DIALOG_MODE: "open", ENFUSION_DIALOG_POLICY: "C:\\policy.json" };
  const load = (bytes: Uint8Array) => loadPolicy(HERE, env, () => bytes, () => bytes.length);
  const file = { ...FILE(exact(BUILD, "OK"), exact(QUIT, "No", "unused")), auto: ["mine"] };
  const refuses = (bytes: Uint8Array, why: string, what: string) => {
    const policy = load(bytes);
    expect(policy.bad, what).toBe(`ENFUSION_DIALOG_POLICY C:\\policy.json: ${why}`);
    for (const r of [...every(BUILD, { policy, roots: INSIDE }), ...every(REGISTER, { policy, roots: INSIDE })]) expect(r, what).toMatchObject({ verdict: "denied", rule: "policy" });
    expect(autoAnswer(BUILD, { policy, roots: INSIDE }), what).toBeUndefined();
  };

  it("M3: byte FF in an unused entry's title, and a truncated sequence at the end of the file: not valid UTF-8", () => {
    const [head, tail] = JSON.stringify(file).split('"Quit"');
    refuses(Buffer.concat([Buffer.from(`${head}"Qu`), Buffer.from([0xff]), Buffer.from(`it"${tail}`)]), "not valid UTF-8", "byte FF");
    refuses(Buffer.concat([Buffer.from(JSON.stringify(file)), Buffer.from([0xe2, 0x82])]), "not valid UTF-8", "truncated at the end");
  });

  it("M3: one UTF-8 byte order mark before valid JSON is accepted as before; two are not JSON", () => {
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    const one = load(Buffer.concat([bom, Buffer.from(JSON.stringify(file))]));
    expect(one.bad).toBeUndefined();
    expect(autoAnswer(BUILD, { policy: one, roots: INSIDE })).toBe("OK");
    expect(load(Buffer.concat([bom, bom, Buffer.from(JSON.stringify(file))])).bad).toContain("is not JSON");
  });

  it("M4: a \\uD800 escape or U+FFFD in any string of any entry or in auto names the key", () => {
    const base = { ...exact(BUILD, "OK") };
    for (const bad of ["\uD800", "\uFFFD"]) {
      const cases: [string, object][] = [
        ["id", { id: `mine${bad}` }],
        ["windowClass", { windowClass: `Qt${bad}` }],
        ["title", { title: `Notice${bad}` }],
        ["bodyHash", { bodyHash: `a${bad}` }],
        ["buttons", { buttons: ["OK", bad] }],
        ["button", { button: `OK${bad}` }],
      ];
      for (const [key, over] of cases) {
        const json = JSON.stringify(FILE(exact(QUIT, "No", "first"), { ...base, ...over }));
        if (bad === "\uD800") expect(json).toContain("\\ud800");
        refuses(Buffer.from(json), `entries.1.${key}: not well-formed text`, key);
      }
      refuses(Buffer.from(JSON.stringify({ ...FILE(base), auto: ["mine", bad] })), "auto: not well-formed text", "auto");
    }
  });
});

describe("M5: the built-in reads the one path from the title and the text together, as the register gate does", () => {
  const TITLE = REGISTER_PROMPT.title;
  const pad = "C:/Test/Addon/Assets/.fbx".length + (wording("").length);
  const sized = (length: number) => d(registerSpec(`C:/Test/Addon/Assets/${"a".repeat(length - pad)}.fbx`));

  it("Cancel is allowed only when the combined input is at most 20,000 characters", () => {
    const alone = TITLE.length + 1;
    for (const length of [20_000 - alone - 1, 20_000 - alone, 20_000 - alone + 1, 19_993, 19_999, 20_000, 20_001]) {
      const dlg = sized(length);
      expect(dlg.text.length).toBe(length);
      const fits = length + alone <= 20_000;
      const r = decide(dlg, "Cancel", ctx("open"));
      expect(r.verdict, String(length)).toBe(fits ? "allowed" : "denied");
      if (!fits) {
        expect(r.rule).toBe("unmatched");
        expect(judge(dlg, ctx()).match).toMatch(/^none \(/);
      }
    }
    expect(19_993 + alone).toBe(20_019);
  });
});

describe("P8, P10, S16L: the match line says only what the verdicts say", () => {
  const e = (button: string, id: string) => exact(QUIT, button, id);

  it("a dialog-wide refusal allows no control and names no entry: deny list, strict, unusable policy, unread, ambiguous", () => {
    const upload = d({ title: "Publish addon", buttons: ["Yes", "No"] });
    const unread = d({ truncated: true });
    for (const [dlg, c, match] of [
      [upload, ctx("open", FILE(exact(upload, "Yes"))), "none (deny list)"],
      [QUIT, ctx("strict", FILE(e("No", "a"))), "none (mode strict)"],
      [QUIT, ctx("open", "not json"), "none (policy)"],
      [unread, ctx("open", FILE(exact(BUILD, "OK"))), "none (structure unknown: the UI Automation read was cut short)"],
      [BUILD, ctx("open", FILE(exact(BUILD, "OK", "a"), exact(BUILD, "OK", "b"))), "none (ambiguous)"],
      [d({ title: "Notice", buttons: ["OK", "OK"] }), ctx("open"), "none (a button name occurs twice)"],
    ] as [DialogFacts, PolicyCtx, string][]) {
      const got = judge(dlg, c);
      expect(got.match).toBe(match);
      expect(got.verdicts.every((v) => v === "denied"), match).toBe(true);
    }
  });

  it("mixed cases list each allowed control in order, then the rules that denied the others", () => {
    expect(judge(QUIT, ctx("open", FILE(e("Cancel", "c")))).match).toBe("entry c (Cancel); others denied (no entry)");
    expect(judge(QUIT, ctx("open", FILE(e("No", "b"), e("Yes", "a")))).match).toBe("entry a (Yes), entry b (No); others denied (no entry)");
    const two = judge(QUIT, ctx("open", FILE(e("No", "a"), e("No", "b"), e("Yes", "y"))));
    expect(two.match).toBe("entry y (Yes); others denied (ambiguous, no entry)");
    expect(two.verdicts).toEqual(["allowed", "denied", "denied"]);
    expect(judge(QUIT, ctx("open", FILE(e("Yes", "a"), e("No", "b"), e("Cancel", "c")))).match).toBe("entry a (Yes), entry b (No), entry c (Cancel); others denied (no entry)");
    const bare = d({ ...QUIT_SPEC, bars: [] });
    expect(judge(bare, ctx("open", FILE(exact(bare, "Yes", "a"), exact(bare, "No", "b"), exact(bare, "Cancel", "c")))).match).toBe("entry a (Yes), entry b (No), entry c (Cancel)");
    expect(judge(BUILD, ctx("open", FILE(exact(BUILD, "OK", "a"), exact(BUILD, { close: true }, "x")))).match).toBe("entry a (OK), entry x (title bar Close)");
  });

  it("the title bar Close is named only when it is allowed and there is one", () => {
    const file = FILE(exact(BUILD, { close: true }));
    expect(judge(BUILD, ctx("open", file)).match).toBe("entry mine (title bar Close); others denied (no entry)");
    const none = d({ bars: [] });
    expect(judge(none, ctx("open", FILE(exact(none, { close: true })))).match).toBe("none (no entry)");
  });

  it("a button name in the line has its line breaks escaped", () => {
    const dlg = d({ buttons: ["OK\n  - match: x"] });
    expect(judge(dlg, ctx("open", FILE(exact(dlg, dlg.buttons[0])))).match).toBe("entry mine (OK\\n  - match: x); others denied (no entry)");
  });

  it("P10: on a register prompt with an outside path Cancel alone is allowed; a gate refusal names no entry and suppresses no other", () => {
    const prompt = d(registerSpec("C:/Elsewhere/x.fbx"));
    expect(judge(prompt, ctx("open", undefined, OUTSIDE))).toEqual({ verdicts: ["denied", "denied", "allowed"], match: "entry register-cancel (Cancel); others denied (register gate)" });
    const file = FILE(exact(GATE, "as Model", "m"), exact(GATE, "Cancel", "c"));
    expect(judge(GATE, ctx("open", file, OUTSIDE))).toEqual({ verdicts: ["denied", "denied", "allowed"], match: "entry c (Cancel); others denied (register gate, no entry)" });
    expect(judge(GATE, ctx("open", FILE(exact(GATE, "as Model", "m")), OUTSIDE)).match).toBe("none (register gate)");
  });
});

describe("the verdict seam", () => {
  it("gives the engine's verdict for every button", () => {
    expect(judge(QUIT, ctx("open", FILE(exact(QUIT, "No")))).verdicts).toEqual(["denied", "allowed", "denied"]);
    expect(judge(BUILD, ctx("open")).verdicts).toEqual(["denied"]);
  });
});

describe("whether a recording of the register prompt may stand behind the built-ins", () => {
  const PATH = "C:/Test/Addon/Assets/QEScratch/probe.fbx";
  const TITLE = "Register Resource File(s)";
  const win = { text: TITLE, cls: "Qt683QWindowIcon" };
  const record = (extra: UiNode[] = [], path = PATH): UiNode => ({
    ...ui("Window", TITLE, [
      ui("Image", ""),
      ui("Text", wording(path)),
      ui("Group", "", [ui("Button", "as Model"), ui("Button", "as Animation"), ui("Button", "Cancel")]),
      ui("CheckBox", "The same for all FBX files"),
      ...extra,
    ]),
    className: "QMessageBox",
  });
  const read = (root: UiNode, truncated = false) => ({ root, truncated });

  it("the exact record is eligible, with any file path in the slot, and says the check box state", () => {
    for (const path of [PATH, "C:/Other/x.fbx"]) expect(registerRecord(win, read(record([], path)))).toEqual({ outcome: "eligible", checkBox: "off" });
    for (const state of ["on", "indeterminate"] as const) {
      const root = record();
      root.children[3].toggle = state;
      expect(registerRecord(win, read(root))).toEqual({ outcome: "eligible", checkBox: state });
    }
  });

  it("an extra stateful control, a changed node, a dirty title bar, a deny-list path or an unread state is recorded, not eligible", () => {
    const unread = record();
    delete unread.children[3].toggle;
    const swapped = record();
    swapped.children[2].children.reverse();
    const noImage = record();
    noImage.children.shift();
    for (const [what, tree] of [
      ["an extra check box", record([ui("CheckBox", "Remember")])],
      ["an extra edit in the title bar", { ...record(), children: [ui("TitleBar", "", [ui("Edit", "x")]), ...record().children] }],
      ["no image", noImage],
      ["button order", swapped],
      ["deny list", record([], "C:/Test/Workshop/x.fbx")],
      ["unread state", unread],
    ] as [string, UiNode][]) {
      expect(registerRecord(win, read(tree)), what).toMatchObject({ outcome: "recorded, not eligible" });
    }
  });

  it("a missing, cut or contradictory read is not recorded", () => {
    for (const [what, w, tree] of [
      ["no tree", win, undefined],
      ["unavailable", win, { unavailable: "busy" }],
      ["truncated", win, read(record(), true)],
      ["a cut title", { ...win, cut: true }, read(record())],
      ["another enumerated title", { ...win, text: "Register" }, read(record())],
      ["a null node name", win, read(record([ui("Text", null as unknown as string)]))],
    ] as [string, Parameters<typeof registerRecord>[0], Parameters<typeof registerRecord>[1]][]) {
      expect(registerRecord(w, tree), what).toMatchObject({ outcome: "not recorded" });
    }
  });
});
