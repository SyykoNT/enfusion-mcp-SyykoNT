import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const SOURCE = `
using System; using System.IO; using System.Text; using System.Collections.Generic;
public static class Harmless {
  [System.Runtime.InteropServices.DllImport("user32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode)] static extern IntPtr CreateWindowExW(uint ex, string cls, string title, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
  public static void Main(string[] args) {
    if (Array.IndexOf(args, "-emcpRun") >= 0) CreateWindowExW(0, "STATIC", "", 0, 0, 0, 0, 0, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
    string self = System.Reflection.Assembly.GetExecutingAssembly().Location;
    var lines = new List<string>();
    Func<string, string> b = s => Convert.ToBase64String(Encoding.UTF8.GetBytes(s ?? ""));
    lines.Add(args.Length.ToString());
    foreach (var a in args) lines.Add(b(a));
    lines.Add(b(Environment.CurrentDirectory));
    lines.Add(b(Environment.GetEnvironmentVariable("SteamAppId")));
    lines.Add(b(Environment.GetEnvironmentVariable("SteamGameId")));
    string pid = System.Diagnostics.Process.GetCurrentProcess().Id.ToString();
    File.WriteAllText(self + "." + pid + ".tmp", string.Join("\\n", lines));
    File.Move(self + "." + pid + ".tmp", self + "." + pid + ".txt");
    if (File.Exists(self + ".sleep")) {
      int ms = int.Parse(File.ReadAllText(self + ".sleep"));
      for (int left = ms; left > 0 && !File.Exists(self + ".stop"); left -= 100) System.Threading.Thread.Sleep(Math.Min(100, left));
    }
  }
}`;

export function buildHarmlessExe(path: string, source = SOURCE): string {
  const script = `$ErrorActionPreference='Stop';Add-Type -OutputType WindowsApplication -OutputAssembly '${path.replace(/'/g, "''")}' -TypeDefinition ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(source).toString("base64")}')))`;
  execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true, stdio: "ignore" });
  return path;
}

export const copyExe = (from: string, to: string) => (copyFileSync(from, to), to);

export interface Seen {
  args: string[];
  cwd: string;
  appId: string;
  gameId: string;
}

export const seenFile = (exe: string, pid: number) => `${exe}.${pid}.txt`;

export async function readSeen(exe: string, pid: number, timeoutMs = 15_000): Promise<Seen> {
  const file = seenFile(exe, pid);
  const until = Date.now() + timeoutMs;
  while (!existsSync(file)) {
    if (Date.now() > until) throw new Error(`no ${file}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  const [count, ...rest] = readFileSync(file, "utf-8").split("\n");
  const text = rest.map((l) => Buffer.from(l, "base64").toString("utf-8"));
  const n = Number(count);
  return { args: text.slice(0, n), cwd: text[n], appId: text[n + 1], gameId: text[n + 2] };
}

export const setSleep = (exe: string, ms: number) => writeFileSync(`${exe}.sleep`, String(ms));
