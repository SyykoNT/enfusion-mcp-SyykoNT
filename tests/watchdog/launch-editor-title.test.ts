import { describe, expect, it, vi } from "vitest";
import { watchLaunch } from "../../src/watchdog/launch.js";
import { launchProcessSnapshot, sleep } from "../../src/utils/process.js";
import { helper } from "../../src/watchdog/win-helper.js";
import { endExactProcess } from "../../src/utils/lane-process.js";

describe("Workbench launch watchdog and editor window titles", () => {
  const root = { pid: 101, ppid: 1, created: 1000, cmd: "" };
  const editor = { hwnd: 1, cls: "Qt683QWindowIcon", text: "World Editor - Worlds/CrashSite.ent", visible: true, owner: 0 };
  const crash = { hwnd: 2, cls: "Qt683QWindowIcon", text: "Crash", visible: true };

  it.each([
    ["an editor window whose world name contains crash", [editor], undefined],
    ["a script editor on an error file", [{ ...editor, text: "Script Editor - Scripts/Game/ErrorHandler.c" }], undefined],
    ["a crash window next to the editor", [editor, crash], `Launch window "Crash"`],
    ["an editor-named modal with an owner, as the launch probe reports it", [editor, { ...crash, text: "World Editor - Error loading Worlds/Bad.ent", owner: 1 }], `Launch window "World Editor - Error loading Worlds/Bad.ent"`],
    ["an editor-named window that names no file", [editor, { ...crash, text: "World Editor - Fatal Error" }], `Launch window "World Editor - Fatal Error"`],
  ] as const)("%s", async (_, wins, message) => {
    const snapshot = vi.fn<typeof launchProcessSnapshot>().mockResolvedValue([root]);
    const windows = vi.fn<typeof helper.launchWindows>().mockResolvedValue({ rows: [{ pid: root.pid, wins: [...wins] }] });
    const watch = watchLaunch(root, { workbench: true }, { snapshot, windows, end: vi.fn<typeof endExactProcess>().mockResolvedValue(true as never) });
    await sleep(100);
    if (message) await expect(watch.finish()).rejects.toThrow(message);
    else await expect(watch.finish()).resolves.toBeUndefined();
  });
});
