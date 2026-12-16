import { describe, expect, it } from "vitest";
import { isDialogWindow, isModal, readTree, readWindow, windowFault } from "../src/dialogs/model.js";
import type { WinInfo } from "../src/watchdog/signals.js";
import { appModal, blockedWindows, indicators } from "./fixtures/dialog-app-modal.js";

const win = (over: Partial<WinInfo> & { hwnd: number }): WinInfo => ({ cls: "Qt683QWindowIcon", text: "", visible: true, enabled: true, owner: 0, ownerEnabled: null, ...over });
const main = win({ hwnd: 4, text: "Resource Manager" });
const mainOff = { ...main, enabled: false };

describe("refined app modal classification", () => {
  const options = { refineAppModal: true };
  const listed = (w: WinInfo, wins: WinInfo[]) => isDialogWindow(w, "workbench", wins, options);
  const modal = (w: WinInfo, wins: WinInfo[]) => isModal(w, wins, options);
  const plugin = { ...appModal, text: "Options" };

  it("G-I1: only the authorization dialog is listed and modal", () => {
    const wins = [...blockedWindows, ...indicators, appModal];
    expect(wins.filter((w) => listed(w, wins))).toEqual([appModal]);
    expect(wins.filter((w) => modal(w, wins))).toEqual([appModal]);
  });

  it("G-I2: nothing is listed or modal with the editor enabled", () => {
    const wins = [...blockedWindows.map((w) => ({ ...w, enabled: true })), ...indicators];
    expect(wins.some((w) => listed(w, wins) || modal(w, wins))).toBe(false);
  });

  it.each([
    ["G-I3: same thread and style zero", plugin, true],
    ["G-I4: same thread and no activate style", { ...indicators[0], threadId: plugin.threadId }, false],
    ["G-I5: another thread and an activatable style", { ...indicators[1], exStyle: 0x00080028 }, false],
    ["G-I6: thread unread despite no activate style", { ...indicators[0], threadId: null }, true],
    ["G-I6: style unread despite another thread", { ...indicators[1], exStyle: null }, true],
    ["G-I6: metadata absent", { ...plugin, exStyle: undefined, threadId: undefined }, true],
  ] as const)("%s", (_name, w, expected) => {
    const wins = [...blockedWindows, w];
    expect(listed(w, wins)).toBe(expected);
    expect(modal(w, wins)).toBe(expected);
  });

  it("G-I6: an unread peer thread cannot rule out a match", () => {
    const wins = [{ ...blockedWindows[0], threadId: null }, plugin];
    expect(listed(plugin, wins)).toBe(true);
    expect(modal(plugin, wins)).toBe(true);
  });

  it("G-I7: owned dialogs and class and title matches retain their independent classification", () => {
    const owned = { ...indicators[0], owner: blockedWindows[0].hwnd, ownerEnabled: false };
    expect(listed(owned, [owned])).toBe(true);
    expect(modal(owned, [owned])).toBe(true);
    for (const w of [{ ...indicators[0], cls: "#32770" }, { ...indicators[1], text: "Opening world" }]) {
      expect(listed(w, [w])).toBe(true);
      expect(modal(w, [w])).toBe(false);
    }
  });
});

it("keeps a classic box readable but its structure unknown if a child or tree element was dropped", () => {
  const w = { ...win({ hwnd: 1, cls: "#32770", text: "Notice" }), children: [], foreignChildren: 2 };
  const root = { type: "Window", className: w.cls, name: w.text, enabled: true, automationId: "", children: [], runtimeId: [], patterns: [] };
  expect(windowFault(w)).toBeUndefined();
  expect(readTree(root, false, w).structure.known).toBe(false);
  expect(readTree(root, false, { ...w, foreignChildren: 0 }, 1).structure.known).toBe(false);
  expect(readTree(root, false, { ...w, foreignChildren: 0 }).structure.known).toBe(true);
  expect(windowFault({ ...w, unread: true })).toBe("the window could not be read as Workbench-owned");
  expect(windowFault({ ...w, ownerUnread: true })).toBe("the window's owner window could not be read");
});

describe("isModal", () => {
  it("counts the live shape as modal: an enabled box with no owner while the main window is disabled", () => {
    const box = win({ hwnd: 5, text: "Script Authorization Required" });
    expect(isModal(box, [mainOff, box])).toBe(true);
  });
  it("does not count an ownerless box when the main window is enabled", () => {
    const box = win({ hwnd: 5 });
    expect(isModal(box, [main, box])).toBe(false);
  });
  it("does not count an ownerless box when no other window is known", () => {
    expect(isModal(win({ hwnd: 5 }))).toBe(false);
  });
  it("does not count a disabled box, and ignores an invisible disabled window", () => {
    const box = win({ hwnd: 5 });
    expect(isModal({ ...box, enabled: false }, [mainOff, box])).toBe(false);
    expect(isModal(box, [{ ...mainOff, visible: false }, box])).toBe(false);
  });
  it("still counts a box whose owner is disabled", () => {
    const box = win({ hwnd: 5, owner: 4, ownerEnabled: false });
    expect(isModal(box, [mainOff, box])).toBe(true);
    expect(isModal(box)).toBe(true);
  });
  it("does not count an owned box whose owner is enabled or unreadable, even with a disabled main window", () => {
    expect(isModal(win({ hwnd: 5, owner: 4, ownerEnabled: true }), [mainOff])).toBe(false);
    expect(isModal(win({ hwnd: 5, owner: 99, ownerEnabled: null }), [mainOff])).toBe(false);
  });
});

describe("isDialogWindow", () => {
  const box = win({ hwnd: 5, text: "MCP Plugin Dialog Probe" });
  const dlg = (w: WinInfo, wins?: WinInfo[]) => isDialogWindow(w, "workbench", wins);

  it("I1: lists an enabled ownerless box with an unknown title while the main window is disabled, and it is modal", () => {
    expect(dlg(box, [mainOff, box])).toBe(true);
    expect(isModal(box, [mainOff, box])).toBe(true);
    expect(dlg(mainOff, [mainOff, box])).toBe(false);
  });
  it("I2: does not list a modeless ownerless box while the main window is enabled", () => {
    expect(dlg(box, [main, box])).toBe(false);
  });
  it("I3: never lists a module window alone, enabled or disabled", () => {
    expect(dlg(main, [main])).toBe(false);
    expect(dlg(mainOff, [mainOff])).toBe(false);
  });
  it("I4: nested plugin boxes: the disabled outer box is not listed by the new rule, the enabled inner one is", () => {
    const outer = { ...box, enabled: false };
    const inner = win({ hwnd: 6, text: "MCP Plugin Dialog Probe 2" });
    expect(dlg(outer, [mainOff, outer, inner])).toBe(false);
    expect(dlg(inner, [mainOff, outer, inner])).toBe(true);
  });
  it("I5: a disabled module window with an enabled owned dialog: the dialog is listed as today, a second module window is not", () => {
    const owned = win({ hwnd: 5, text: "Options", owner: 4, ownerEnabled: false });
    const mainB = win({ hwnd: 8, text: "Script Editor" });
    expect(dlg(owned, [mainOff, owned, mainB])).toBe(true);
    expect(dlg(mainB, [mainOff, owned, mainB])).toBe(false);
  });
  it("I5: a disabled module window whose owned window is itself disabled still counts as the app-modal sign", () => {
    const ownedOff = win({ hwnd: 7, text: "Options", owner: 4, ownerEnabled: false, enabled: false });
    expect(dlg(box, [mainOff, ownedOff, box])).toBe(true);
  });
  it("I6: pins the trade-off: with two module windows and an app-modal box, the enabled second module window is listed too", () => {
    const mainB = win({ hwnd: 8, text: "Script Editor" });
    expect(dlg(box, [mainOff, box, mainB])).toBe(true);
    expect(dlg(mainB, [mainOff, box, mainB])).toBe(true);
  });
  it("I7: the new rule does not apply to a box with an owner", () => {
    for (const ownerEnabled of [true, null] as const) expect(dlg(win({ hwnd: 5, text: "Probe", owner: 4, ownerEnabled }), [mainOff])).toBe(false);
    expect(dlg(win({ hwnd: 5, text: "Probe", owner: 4, ownerEnabled: false }), [mainOff])).toBe(true);
  });
  it("I8: a known title, a #32770 box and a Validating title are dialogs as today, with or without a disabled main window", () => {
    const known = [
      win({ hwnd: 5, text: "Script Authorization Required" }),
      win({ hwnd: 6, text: "Opening world" }),
      win({ hwnd: 7, cls: "#32770", text: "Notice", owner: 4, ownerEnabled: true }),
      win({ hwnd: 9, text: "Validating scripts" }),
    ];
    for (const w of known) {
      expect(dlg(w, [main, w])).toBe(true);
      expect(dlg(w, [mainOff, w])).toBe(true);
    }
  });
  it("I9: every visible window of a CrashReporter is a dialog, an invisible one is not", () => {
    expect(isDialogWindow(main, "crashreporter", [main])).toBe(true);
    expect(isDialogWindow(box, "crashreporter")).toBe(true);
    expect(isDialogWindow({ ...box, visible: false }, "crashreporter", [mainOff])).toBe(false);
  });
  it("I10: without a window list it is today's result", () => {
    expect(dlg(box)).toBe(false);
    expect(dlg(main)).toBe(false);
    expect(dlg(win({ hwnd: 5, text: "Opening world" }))).toBe(true);
    expect(dlg(win({ hwnd: 5, owner: 4, ownerEnabled: false }))).toBe(true);
  });
  it("I11: a box with no enabled state is not listed by the new rule while the main window is disabled", () => {
    const noState = { ...box, enabled: undefined };
    expect(dlg(noState, [mainOff, noState])).toBe(false);
  });
  it("never lists an invisible box", () => {
    expect(dlg({ ...box, visible: false }, [mainOff])).toBe(false);
  });
});

describe("readWindow", () => {
  it("marks a classic box with no children as unread, and no other window", () => {
    expect(readWindow(win({ hwnd: 7, cls: "#32770" }), "x").childrenUnread).toBe(true);
    expect(readWindow(win({ hwnd: 7, cls: "#32770", children: [] }), "x").childrenUnread).toBeUndefined();
    const qt = readWindow(win({ hwnd: 7, buttons: ["OK"] }), "x");
    expect([qt.childrenUnread, qt.buttons.map((b) => b.name)]).toEqual([undefined, ["OK"]]);
  });
});
