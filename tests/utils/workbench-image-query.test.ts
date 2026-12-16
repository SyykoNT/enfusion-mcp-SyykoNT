import { describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { findPids, workbenchCommandLines } from "../../src/utils/process.js";
import { findWorkbenchPids, workbenchImages } from "../../src/utils/workbench-image.js";

vi.mock("node:child_process", async (orig) => ({ ...(await orig<typeof import("node:child_process")>()), execFileSync: vi.fn(() => "") }));
vi.unmock("../../src/utils/process.js");

const select = " | Select-Object ProcessId,ParentProcessId,CommandLine,@{n='Created';e={([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}} | ConvertTo-Json -Compress";
const script = (images: string[]) => {
  vi.mocked(execFileSync).mockClear();
  workbenchCommandLines(images);
  const args = vi.mocked(execFileSync).mock.calls[0][1] as string[];
  return Buffer.from(args.at(-1)!, "base64").toString("utf16le");
};

describe.runIf(process.platform === "win32")("Workbench process queries", () => {
  it("with no lane keep the tasklist call and the WQL filter as before", () => {
    vi.mocked(execFileSync).mockClear().mockReturnValueOnce(`"ArmaReforgerWorkbenchSteamDiag.exe","5","Console","1","1 K"`);
    expect(findWorkbenchPids({})).toEqual([5]);
    expect(vi.mocked(execFileSync).mock.calls.map((c) => [c[0], c[1]])).toEqual([
      ["tasklist", ["/fo", "csv", "/nh", "/fi", "imagename eq ArmaReforgerWorkbenchSteamDiag.exe"]],
    ]);
    expect(script(workbenchImages({}))).toBe(`Get-CimInstance Win32_Process -Filter "Name='ArmaReforgerWorkbenchSteamDiag.exe'"${select}`);
  });

  it("with no lane send the PowerShell command of d74cfbd byte for byte", () => {
    const before =
      `Get-CimInstance Win32_Process -Filter "Name='ArmaReforgerWorkbenchSteamDiag.exe'" | Select-Object ProcessId,ParentProcessId,CommandLine,` +
      `@{n='Created';e={([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}} | ConvertTo-Json -Compress`;
    expect(script(workbenchImages({}))).toBe(before);
  });

  it("leaves a name that is not literal out of the CIM filter, and asks nothing when none is left", () => {
    expect(script(["a.exe", "powersh*", "-P1.exe"])).toBe(`Get-CimInstance Win32_Process -Filter "Name='a.exe'"${select}`);
    vi.mocked(execFileSync).mockClear();
    expect(workbenchCommandLines(["powersh*"])).toEqual([]);
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it("joins several images with OR, a quote escaped for WQL and $ and backtick for PowerShell", () => {
    expect(script(["a.exe", "Example's $x`y.exe"])).toBe(`Get-CimInstance Win32_Process -Filter "Name='a.exe' OR Name='Example\\'s \`$x\`\`y.exe'"${select}`);
  });
});

const notLiteral = ["powersh*", "a?.exe", "-P1.exe", "", '""', 'a"b.exe', "x\\y.exe", "x/y.exe", "a\nb.exe", " node.exe", "node.exe "];

describe.runIf(process.platform === "win32")("a name that is not literal", () => {
  it.each(notLiteral)("%j starts no tasklist", (name) => {
    vi.mocked(execFileSync).mockClear();
    expect(findPids(name)).toEqual([]);
    expect(execFileSync).not.toHaveBeenCalled();
  });
});

describe("the pgrep fallback", () => {
  it("asks only for a literal name", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "linux" });
    try {
      vi.resetModules();
      const run = (await import("node:child_process")).execFileSync;
      const { findPids: find } = await import("../../src/utils/process.js");
      vi.mocked(run).mockClear().mockReturnValue("21\n");
      for (const name of notLiteral) expect(find(name)).toEqual([]);
      expect(find("powersh.*")).toEqual([]);
      expect(find("a|b.exe")).toEqual([]);
      expect(run).not.toHaveBeenCalled();
      expect(find("ExampleWorkbench.exe")).toEqual([21]);
      expect(vi.mocked(run).mock.calls[0].slice(0, 2)).toEqual(["pgrep", ["-x", "--", "ExampleWorkbench"]]);
    } finally {
      Object.defineProperty(process, "platform", platform);
      vi.resetModules();
    }
  });
});
