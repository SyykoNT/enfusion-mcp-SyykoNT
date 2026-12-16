import { describe, it, expect } from "vitest";
import { ANSWER_SCRIPT, DIALOG_SCRIPT, PRESS_CHECKS, answerDialog, runPs, withArgs, type PsRunner } from "../../src/watchdog/probe.js";
import { HELPER_SCRIPT, WALK_SCRIPT } from "../../src/watchdog/win-helper.js";
import { dialogKind, isDialog, textHash } from "../../src/watchdog/signals.js";

const body = ANSWER_SCRIPT.split("function Owned($h)")[1];

describe("ANSWER_SCRIPT", () => {
  it("has a body that sends no input, focuses nothing and posts no window message", () => {
    expect(body.length).toBeGreaterThan(300);
    for (const banned of ["SetForegroundWindow", "SetFocus", "ShowWindow", "SendInput", "SendKeys", "PostMessage", "SendMessage", "keybd_event", "mouse_event", "Stop-Process", "taskkill", "WM_CLOSE"]) {
      expect(body, banned).not.toContain(banned);
    }
  });

  it("presses with one UI Automation Invoke, and only the buttons Yes, No and Yes to All", () => {
    expect(body.match(/Invoke\(/g)).toHaveLength(1);
    expect(body).toContain("1 { 'Yes' } 2 { 'No' } 3 { 'Yes to All' } 4 { 'Ignore' } default { $null }");
    expect(body).not.toContain("No to All");
    expect(body).toContain("-ceq $want");
  });

  it("re-checks the owner PID, visibility, the exact title, the text hash and a single exactly named button before pressing", () => {
    for (const check of [
      "$owner -eq $WbPid", "IsWindowVisible($h)", "$title = if ($Choice -eq 4) { 'Virtual machine exception' } else { 'Script Authorization Required' }", "-cne $title", "$Choice -ne 4 -and $hash -ne [uint64]$TextHash", "$btn.Count -ne 1",
    ]) {
      expect(body, check).toContain(check);
    }
    expect(body.indexOf("$hash -ne")).toBeLessThan(body.indexOf("InvokeButton $btn[0]"));
    expect(body.indexOf("$btn.Count -ne 1")).toBeLessThan(body.indexOf("InvokeButton $btn[0]"));
  });

  it("is given integers only: the PID, the window, the choice and the text hash", () => {
    const s = withArgs(ANSWER_SCRIPT, { WbPid: 7, Hwnd: 100, Choice: 2, TextHash: 3735928559 });
    expect(s.startsWith("$WbPid = 7\n$Hwnd = 100\n$Choice = 2\n$TextHash = 3735928559\n")).toBe(true);
    expect(() => withArgs(ANSWER_SCRIPT, { Choice: Number("1; Stop-Process") })).toThrow(/integer/);
  });

  it("leaves DIALOG_SCRIPT as it was: a read-only body that never invokes", () => {
    const dialogBody = DIALOG_SCRIPT.split("$titles = @(")[1];
    expect(dialogBody).not.toContain("Invoke(");
    expect(dialogBody).not.toContain("InvokePattern");
  });
});

describe("answerDialog through a stub runner", () => {
  const stub = (out: string, code = 0) => {
    const calls: { script: string; timeout?: number }[] = [];
    const run: PsRunner = async (script, timeout) => (calls.push({ script, timeout }), { code, out });
    return { run, calls };
  };

  it("runs the script once with the four integers and returns its last line", async () => {
    const { run, calls } = stub("answered Yes\r\n");
    expect(await answerDialog(9, 77, 1, 123, 1000, run)).toBe("answered Yes");
    expect(calls).toHaveLength(1);
    expect(calls[0].script.split("\n").slice(0, 4)).toEqual(["$WbPid = 9", "$Hwnd = 77", "$Choice = 1", "$TextHash = 123"]);
  });

  it("refuses a choice that is not 1 to 4 without running anything (No to All does not exist)", async () => {
    const { run, calls } = stub("answered No to All");
    expect(await answerDialog(9, 77, 5 as 1, 123, 1000, run)).toMatch(/^refused: choice/);
    expect(await answerDialog(9, 77, 0 as 1, 123, 1000, run)).toMatch(/^refused: choice/);
    expect(calls).toHaveLength(0);
  });

  it("passes the script's refusal on, and says so when the script printed nothing", async () => {
    expect(await answerDialog(9, 77, 1, 1, 1000, stub("answered Yes\r\n", 2).run)).toBe("unknown: answered Yes");
    expect(await answerDialog(9, 77, 1, 1, undefined, stub("answered Yes\r\n").run)).toBe("unknown: the Workbench creation time is not known");
    expect(await answerDialog(9, 77, 2, 1, 1000, stub("refused: the dialog text changed\r\n", 2).run)).toBe("unknown: refused: the dialog text changed");
    expect(await answerDialog(9, 77, 2, 1, 1000, stub("", 1).run)).toBe("unknown: exit 1");
  });
});

describe.skipIf(process.platform !== "win32")("ANSWER_SCRIPT in PowerShell", () => {
  it("hashes the same owned texts on listing and answer and checks the button again before Invoke", { timeout: 60_000 }, async () => {
    const fixture = `using namespace System.Windows.Automation
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
class EmcpWatch {
 static [int] OpenProcess($a,$b,$c){return 1}
 static [int] Born($p){return 1000}
 static [int] GetWindowThreadProcessId($h,[ref]$p){$p.Value=7;return 1}
 static [bool] IsWindowVisible($h){return $true}
 static [string] Text($h){return 'Script Authorization Required'}
}
class TestAe {static [object]$ControlTypeProperty;static [object]$root;static [object] FromHandle($h){return [TestAe]::root}}
$ae=[TestAe]
[TestAe]::ControlTypeProperty=[AutomationElement]::ControlTypeProperty
$root=[pscustomobject]@{Current=@{ProcessId=7}}
function E($by,$name){[pscustomobject]@{Current=@{ProcessId=$by;Name=$name}}}
$no=E 7 $label
$no.Current=[pscustomobject]$no.Current
$no.Current | Add-Member ScriptProperty ProcessId {$script:looks++; if($change -and $script:looks -gt 1){99}else{7}} -Force
$root | Add-Member ScriptMethod FindAll {param($scope,$condition)
 if ($condition.Value -eq [ControlType]::Text.Id) {return ,@(E 7 'first'; if($mixed){E 99 'untrusted'}; E 7 'last')}
 ,@(if($mixed){E 99 $label}; if(!$missing){$no})
}
[TestAe]::root=$root
`;
    const names = HELPER_SCRIPT.slice(HELPER_SCRIPT.indexOf("function Names("), HELPER_SCRIPT.indexOf("function Born("));
    const setup = (mixed: boolean, label: string) => fixture.replace("$root=[pscustomobject]", `$mixed=$${mixed};$label='${label}'\n$root=[pscustomobject]`);
    const hashFor = async (mixed: boolean) => {
      const listing = await runPs(`${setup(mixed, "No")}\n${WALK_SCRIPT}\n${names}\n$boundTo=7; @(Names $root ([ControlType]::Text)) -join [char]10`);
      expect(listing.out.trim().split(/\r?\n/)).toEqual(["first", "last"]);
      return textHash(listing.out.trim().replace(/\r\n/g, "\n"));
    };
    const answer = ANSWER_SCRIPT.slice(ANSWER_SCRIPT.indexOf(PRESS_CHECKS)).replace("$ae = [System.Windows.Automation.AutomationElement]", "$ae = [TestAe]").replace(/^function InvokeButton.*$/m, "function InvokeButton($b) { ('invoke '+$b.Current.ProcessId+' '+$b.Current.Name) | Out-Host; if($fails){throw 'provider error'} }");
    const w = [{ hwnd: 15, cls: "Qt", text: "Script Authorization Required", visible: true, ownerUnread: true }].find((w) => isDialog(w) && dialogKind(w) === "script_authorization")!;
    let hash = await hashFor(true);
    const check = async (created: number, change: boolean, fails: boolean, choice = 2, mixed = true, extra = "") => {
      const label = ["Yes", "No", "Yes to All"][choice - 1];
      const r = await runPs(`${setup(mixed, label)}\n$change=$${change};$fails=$${fails}\n${extra}\n${withArgs(answer, { WbPid: 7, Hwnd: w.hwnd, Choice: choice, Created: created, TextHash: hash })}`);
      return [r.code, r.out.trim().split(/\r?\n/)];
    };
    for (const mixed of [false, true]) {
      hash = await hashFor(mixed);
      for (const [i, button] of ["Yes", "No", "Yes to All"].entries()) {
        expect(await check(1000, false, false, i + 1, mixed)).toEqual([0, [`invoke 7 ${button}`, `answered ${button}`]]);
      }
    }
    expect(await check(1000, false, false, 2, true, "$root.Current.ProcessId=99")).toEqual([2, ["unknown: the root element could not be read as Workbench-owned"]]);
    expect(await check(1000, false, false, 2, true, "$missing=$true")).toEqual([2, ["unknown: no single owned button named No"]]);
    expect(await check(999, false, false)).toEqual([2, ["unknown: the window could not be read as Workbench-owned"]]);
    expect(await check(1000, true, false)).toEqual([2, ["unknown: the button could not be read as Workbench-owned"]]);
    expect(await check(1000, false, true)).toEqual([2, ["invoke 7 No", "unknown: the Invoke call failed (provider error); it may have run"]]);
  });
  it("refuses a window that is not there, and recomputes the same hash as textHash (also for non-ASCII text)", async () => {
    const gone = await runPs(withArgs(ANSWER_SCRIPT, { WbPid: 4, Hwnd: 1, Choice: 1, TextHash: 0 }), 30_000);
    expect(gone.out.trim()).toBe("unknown: the window could not be read as Workbench-owned");
    expect((await runPs(withArgs(ANSWER_SCRIPT, { WbPid: 4, Hwnd: 1, Choice: 5, TextHash: 0 }), 30_000)).out.trim()).toBe("refused: choice must be 1, 2, 3 or 4");

    const loop = ANSWER_SCRIPT.split("\n").filter((l) => l.startsWith("[uint64]$hash") || l.startsWith("foreach ($c in $text.ToCharArray())")).join("\n");
    const sample = "Allow script 'Scripts/Game/ä.c:32'\nmethod 'X.Y'? 😀";
    const ps = `$text = ('Allow script ''Scripts/Game/' + [string][char]228 + '.c:32''' + [string][char]10 + 'method ''X.Y''? ' + [string][char]0xD83D + [string][char]0xDE00)\n${loop}\n$hash`;
    const r = await runPs(ps, 30_000);
    expect(Number(r.out.trim())).toBe(textHash(sample));
  });
});
