import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { appModal, blockedWindows, indicators } from "../fixtures/dialog-app-modal.js";
import { ANSWER_SCRIPT, PROBE_SCRIPT, DISMISS_SCRIPT, DIALOG_SCRIPT, TITLES_SCRIPT, PRESS_CHECKS, dismissLeakAssert, probeDialogs, probeTitles, runPs, startProbe, withArgs, type PsRunner } from "../../src/watchdog/probe.js";
import { formatDialogs, isDialog } from "../../src/watchdog/signals.js";

describe("probe scripts", () => {
  it.each([["probe", PROBE_SCRIPT], ["dismiss", DISMISS_SCRIPT], ["dialogs", DIALOG_SCRIPT], ["titles", TITLES_SCRIPT]])("%s never focuses, shows, closes or ends anything", (_n, script) => {
    for (const banned of ["SetForegroundWindow", "SetFocus", "ShowWindow", "WM_CLOSE", "Stop-Process", "taskkill"]) {
      expect(script).not.toContain(banned);
    }
  });

  it("the only message posted is BM_CLICK", () => {
    expect(PROBE_SCRIPT).not.toContain("]::PostMessage(");
    expect([...DISMISS_SCRIPT.matchAll(/\]::PostMessage\(([^)]*)\)/g)].map((m) => m[1].split(",")[1].trim())).toEqual(["0x00F5"]);
  });

  it("the dialog probe body calls nothing that sends input, focuses or posts", () => {
    const body = DIALOG_SCRIPT.split("$titles = @(")[1];
    expect(body.length).toBeGreaterThan(100);
    for (const banned of ["PostMessage", "SendMessage", "Invoke(", "InvokePattern", "SetFocus", "SetForegroundWindow", "SendInput", "SendKeys", "Click"]) {
      expect(body).not.toContain(banned);
    }
    expect(DIALOG_SCRIPT).not.toContain("]::PostMessage(");
  });

  it.each([["probe", PROBE_SCRIPT, ["WbPid", "Port"]], ["dismiss", DISMISS_SCRIPT, ["WbPid", "Hwnd", "Button"]], ["dialogs", DIALOG_SCRIPT, ["WbPid"]], ["titles", TITLES_SCRIPT, ["WbPid"]], ["answer", ANSWER_SCRIPT, ["WbPid", "Hwnd", "Choice", "TextHash"]]] as const)(
    "%s never assigns to a variable named like one of its parameters, whatever the case",
    (_n, script, params) => {
      const assigned = [...script.matchAll(/\$(\w+)\s*=(?!=)/g)].map((m) => m[1].toLowerCase());
      for (const p of params) expect(assigned).not.toContain(p.toLowerCase());
    }
  );

  it("takes integer parameters only", () => {
    expect(withArgs("x", { WbPid: 12, Hwnd: 34 })).toBe("$WbPid = 12\n$Hwnd = 34\nx");
    expect(() => withArgs("x", { WbPid: Number("1; Stop") })).toThrow(/integer/);
  });
});

describe("dismissLeakAssert through a stub runner", () => {
  it.skipIf(process.platform !== "win32")("checks the creation time and child twice before posting Ignore and verifies the post result", { timeout: 60_000 }, async () => {
    const body = DISMISS_SCRIPT.slice(DISMISS_SCRIPT.indexOf(PRESS_CHECKS)).replace(/^function Post\(.*$/m, "function Post($buttonHandle) { 'post' | Out-Host; $postOk }");
    const stub = `class EmcpWatch {
      static [int]$buttonReads
      static [int]$change
      static [bool]$mixed
      static [bool]$wrongClass
      static [int] OpenProcess($a,$b,$c){return 1}
      static [long] Born($p){return 1000}
      static [int] GetWindowThreadProcessId($h,[ref]$p){
        $p.Value=7
        if([int]$h -eq 3){$p.Value=99}
        if([int]$h -eq 2){[EmcpWatch]::buttonReads++; if([EmcpWatch]::change -and [EmcpWatch]::buttonReads -ge [EmcpWatch]::change){$p.Value=99}}
        return 1
      }
      static [bool] IsWindowVisible($h){return $true}
      static [IntPtr[]] Kids($h){if([EmcpWatch]::mixed){return [IntPtr[]](2,3,4)};return [IntPtr[]](2,4)}
      static [string] Cls($h){if([int]$h -eq 3){throw 'foreign read'};if([int]$h -eq 1 -and ![EmcpWatch]::wrongClass){return '#32770'};if([int]$h -eq 2){return 'Button'};return 'Static'}
      static [string] Text($h){if([int]$h -eq 2){return '&Ignore'};return 'Resources are leaking! Check log!'}
    }`;
    const check = async (created: number, change: number, postOk: boolean, wrongClass = false) => {
      const r = await runPs(withArgs(`${stub}\n[EmcpWatch]::mixed=$true;[EmcpWatch]::wrongClass=$${wrongClass};[EmcpWatch]::change=${change};$postOk=$${postOk}\n${body}`, { WbPid: 7, Hwnd: 1, Button: 2, Created: created }));
      return [r.code, r.out.trim().split(/\r?\n/)];
    };
    expect(await check(1000, 0, true)).toEqual([0, ["post", "posted"]]);
    expect(await check(999, 0, true)).toEqual([2, ["unknown: the window could not be read as Workbench-owned"]]);
    expect(await check(1000, 2, true)).toEqual([2, ["unknown: not the leak assert or no owned &Ignore button"]]);
    expect(await check(1000, 3, true)).toEqual([2, ["unknown: the Ignore button could not be read as Workbench-owned"]]);
    expect(await check(1000, 0, true, true)).toEqual([2, ["unknown: the window is not a dialog box of that Workbench"]]);
    expect(await check(1000, 0, false)).toEqual([2, ["post", "unknown: the Ignore message was not posted"]]);
    const say = DISMISS_SCRIPT.split("\n").find((l) => l.startsWith("function Say("))!;
    for (const mixed of [false, true]) {
      const w = [{ hwnd: 1, cls: "#32770", text: "Assertion", visible: true, ownerUnread: true }].find(isDialog)!;
      const post = vi.fn(async (s: string) => {
        const prefix = s.slice(0, s.indexOf(DISMISS_SCRIPT));
        const result = await runPs(`${prefix}${stub}\n${say}\n[EmcpWatch]::mixed=$${mixed}\n${body.replace("'post' | Out-Host; $postOk", "($buttonHandle -eq 2)")}`);
        if (!s.includes("$Button = 0\n")) expect(result.out.trim()).toBe("posted");
        return result;
      });
      expect(await dismissLeakAssert(7, w.hwnd, 1000, post, async () => ({ wins: [] }))).toBe("clicked");
      expect(post).toHaveBeenCalledTimes(2);
    }
  });
  const dialog = (reason: string, button: string) => JSON.stringify({
    hwnd: 100, cls: "#32770", text: "Assertion", visible: true,
    children: [{ hwnd: 101, cls: "Static", text: `Reason: ${reason}` }, { hwnd: 102, cls: "Button", text: button }],
  });
  const runner = (look: { code: number; out: string }) => {
    const calls: string[] = [];
    const run: PsRunner = async (s) => {
      calls.push(s);
      return s.includes("$Button = 0") ? look : { code: 0, out: "posted\r\n" };
    };
    return { run, calls };
  };

  it("clicks the &Ignore button of the exact leak assert", async () => {
    const { run, calls } = runner({ code: 0, out: dialog("Resources are leaking! Check log!", "&Ignore") });
    expect(await dismissLeakAssert(7, 100, 1000, run, async () => ({ wins: [] }))).toBe("clicked");
    expect(calls[1]).toMatch(/^\$WbPid = 7\n\$Hwnd = 100\n\$Button = 102\n/);
  });

  it.each([
    ["other text", { code: 0, out: dialog("Something else", "&Ignore") }],
    ["no Ignore button", { code: 0, out: dialog("Resources are leaking! Check log!", "&Abort") }],
    ["window gone", { code: 2, out: "refused: the window is gone or is not a dialog box of that Workbench" }],
    ["garbage", { code: 0, out: "not json" }],
  ])("refuses on %s and never runs the click", async (_n, look) => {
    const { run, calls } = runner(look);
    expect(await dismissLeakAssert(7, 100, 1000, run)).toMatch(look.code ? /^unknown:/ : /^refused/);
    expect(calls).toHaveLength(1);
  });

  it("does not acknowledge a failed post or a posted message whose window remains visible", async () => {
    const look = { code: 0, out: dialog("Resources are leaking! Check log!", "&Ignore") };
    const shown = { hwnd: 100, text: "Assertion", cls: "#32770", visible: true };
    const windows = vi.fn(async () => ({ wins: [shown] }));
    expect(await dismissLeakAssert(7, 100, 1000, async (s) => s.includes("$Button = 0") ? look : { code: 2, out: "posted" }, windows)).toBe("unknown: posted");
    expect(windows).not.toHaveBeenCalled();
    vi.useFakeTimers();
    try {
      const result = dismissLeakAssert(7, 100, 1000, runner(look).run, windows);
      await vi.advanceTimersByTimeAsync(2250);
      expect(await result).toBe("unconfirmed: the Ignore message was posted but the dialog is still shown");
      expect(windows).toHaveBeenCalledWith(7, false, 1000);
      const uncertain = dismissLeakAssert(7, 100, 1000, runner(look).run, async () => ({ wins: [{ ...shown, ownerUnread: true }] }));
      await vi.advanceTimersByTimeAsync(2250);
      expect(await uncertain).toBe("unconfirmed: the Ignore message was posted; whether the dialog closed is unknown (the window could not be read as Workbench-owned)");
    } finally { vi.useRealTimers(); }
  });
});

describe("probeDialogs through a stub runner", () => {
  it("leaves the input indicators of Windows out beside disabled Workbench windows", async () => {
    const run: PsRunner = async () => ({ code: 0, out: JSON.stringify({ wins: [...blockedWindows, ...indicators, appModal] }) });
    expect(await probeDialogs([11], run)).toEqual([{ pid: 11, dialogs: [appModal] }]);
  });

  it("leaves the progress window of a script reload out, and keeps it when its texts were not read", async () => {
    const main = { hwnd: 5, cls: "Qt683QWindowIcon", text: "Enfusion Workbench - MCP Scratch", visible: true, enabled: false, owner: 0, ownerEnabled: null };
    const progress = { hwnd: 6, cls: "Qt683QWindowIcon", text: "Arma Reforger Workbench", visible: true, enabled: true, owner: 5, ownerEnabled: false, children: [], buttons: [] };
    const listed = async (w: object) => {
      const r = (await probeDialogs([11], async () => ({ code: 0, out: JSON.stringify({ wins: [main, w] }) })))[0];
      return "dialogs" in r && r.dialogs.length;
    };
    expect(await listed(progress)).toBe(0);
    expect(await listed({ ...progress, cls: "Qt6100QWindowIcon" })).toBe(0);
    expect(await listed({ ...progress, buttons: ["OK"] })).toBe(1);
    expect(await listed({ ...progress, children: [{ hwnd: 0, cls: "Text", text: "Save?" }] })).toBe(1);
    expect(await listed({ ...progress, namesTruncated: true })).toBe(1);
    expect(await listed({ ...progress, cut: true })).toBe(1);
    expect(await listed({ ...progress, cls: "Qt683QWindowToolSaveBits" })).toBe(1);
    expect(await listed({ ...progress, children: undefined, buttons: undefined })).toBe(1);
    expect(await listed({ ...progress, text: "Reload world" })).toBe(1);
  });

  it("reports an unread handle without classifying it or passing an empty title", async () => {
    const run = async () => ({ code: 0, out: JSON.stringify({ wins: [{ hwnd: 7, cls: "", text: "", unread: true }] }) });
    const r = await probeDialogs([11], run);
    expect(r).toEqual([{ pid: 11, dialogs: [], unread: [7] }]);
    expect(formatDialogs(r).split("\n")).toContain("1 window(s) of Workbench PID 11 could not be read as its own; they may be dialogs.");
    expect(await probeTitles(11, run)).toEqual({ unavailable: "a window of the Workbench could not be read as its own" });
  });
  const modal = { hwnd: 5, cls: "Qt683QWindowIcon", text: "Validating $A:Worlds/B.ent", visible: true, owner: 4, ownerEnabled: false, buttons: ["Yes", "No"] };
  const main = { hwnd: 4, cls: "Qt683QWindowIcon", text: "World Editor", visible: true, owner: 0, ownerEnabled: null };

  it("runs once per PID with the PID as the only argument and keeps only the dialogs", async () => {
    const calls: [string, number | undefined][] = [];
    const run: PsRunner = async (s, t) => {
      calls.push([s, t]);
      return { code: 0, out: `${JSON.stringify({ wins: [main, modal] })}\r\n` };
    };
    expect(await probeDialogs([11, 12], run)).toEqual([{ pid: 11, dialogs: [modal] }, { pid: 12, dialogs: [modal] }]);
    expect(calls.map((c) => c[0].split("\n")[0])).toEqual(["$WbPid = 11", "$WbPid = 12"]);
    expect(calls[0][1]).toBe(8000);
  });

  it.each([
    ["malformed JSON", async () => ({ code: 0, out: "not json" })],
    ["a failed run", async () => ({ code: 1, out: "" })],
    ["a rejected runner", async () => { throw new Error("spawn powershell ENOENT"); }],
  ])("reports %s as unavailable", async (_n, run) => {
    const [r] = await probeDialogs([11], run as PsRunner);
    expect(r).toMatchObject({ pid: 11 });
    expect(r).toHaveProperty("unavailable");
  });

  it("off Windows reports unavailable without starting PowerShell", async () => {
    const real = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "linux" });
    try {
      expect(await probeDialogs([5])).toEqual([{ pid: 5, unavailable: "only Windows can be checked" }]);
    } finally {
      Object.defineProperty(process, "platform", real);
    }
  });

  it("returns nothing for no PIDs and does not run", async () => {
    const run = vi.fn();
    expect(await probeDialogs([], run)).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("startProbe", () => {
  it("parses each JSON line and restarts a probe that died", () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const children: (EventEmitter & { stdout: PassThrough; kill: () => void })[] = [];
    const fakeSpawn = vi.fn(() => {
      const c = Object.assign(new EventEmitter(), { stdout: new PassThrough(), kill: vi.fn() });
      children.push(c);
      return c;
    });
    const seen: unknown[] = [];
    const probe = startProbe(42, 5775, (s) => seen.push(s), fakeSpawn as never);
    expect(fakeSpawn).toHaveBeenCalledTimes(1);
    return new Promise<void>((done) => {
      children[0].stdout.write('{"t":1,"alive":true}\nwarning text\n{"t":2,');
      children[0].stdout.end('"alive":false}\n');
      setImmediate(() => {
        expect(seen).toEqual([{ t: 1, alive: true }, { t: 2, alive: false }]);
        children[0].emit("exit", 0);
        vi.advanceTimersByTime(5000);
        expect(fakeSpawn).toHaveBeenCalledTimes(2);
        probe.stop();
        expect(children[1].kill).toHaveBeenCalled();
        children[1].emit("exit", 1);
        vi.advanceTimersByTime(5000);
        expect(fakeSpawn).toHaveBeenCalledTimes(2);
        vi.useRealTimers();
        done();
      });
    });
  });
});
