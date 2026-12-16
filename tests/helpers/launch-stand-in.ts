import { buildHarmlessExe } from "./harmless-exe.js";

export const buildLaunchStandIn = (exe: string) => buildHarmlessExe(exe, String.raw`
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public static class LaunchStandIn {
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern IntPtr GetThreadDesktop(uint id);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool GetUserObjectInformationW(IntPtr obj, int index, StringBuilder text, int size, out int needed);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int MessageBoxW(IntPtr parent, string body, string title, uint flags);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr CreateWindowExW(uint ex, string cls, string title, uint style, int x, int y, int w, int h, IntPtr p, IntPtr menu, IntPtr inst, IntPtr param);
  static readonly IntPtr Z = IntPtr.Zero;
  static void Child(string exe, string[] args) {
    string words = string.Join(" ", Array.ConvertAll(args, a => "\"" + a.Replace("\"", "\\\"") + "\""));
    Process.Start(new ProcessStartInfo(exe, words) { UseShellExecute = false });
  }
  public static int Main(string[] args) {
    var desktop = new StringBuilder(256);
    int needed;
    if (!GetUserObjectInformationW(GetThreadDesktop(GetCurrentThreadId()), 2, desktop, 512, out needed) ||
        !desktop.ToString().StartsWith("Emcp-", StringComparison.Ordinal)) return 9;
    string mode = args[0], marker = args[1];
    var self = Process.GetCurrentProcess();
    File.WriteAllText(marker + "." + self.Id, desktop.ToString());
    if (mode != "child-msgbox" && mode != "spawn-quiet") CreateWindowExW(0, "STATIC", "", 0, 0, 0, 0, 0, Z, Z, Z, Z);
    if (mode == "exit") { Thread.Sleep(500); return 0; }
    var fuse = new Thread(() => { Thread.Sleep(25000); Environment.Exit(0); });
    fuse.Start();
    if (mode == "child-msgbox" || mode == "spawn-quiet") {
      Child(self.MainModule.FileName, new [] { mode == "child-msgbox" ? "msgbox" : "quiet", marker, args[2], args[3] });
      Child(Path.Combine(Path.GetDirectoryName(self.MainModule.FileName), "CrashReporter.exe"), new [] { "quiet", marker });
      Thread.Sleep(25000);
      return 0;
    }
    if (mode == "msgbox-delay") Thread.Sleep(2000);
    if (mode == "msgbox" || mode == "msgbox-delay" || mode == "leak") {
      File.WriteAllText(marker + ".shown", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds().ToString());
      MessageBoxW(Z, args[3], args[2], mode == "leak" ? 2u : 0u);
    }
    if (mode == "window") {
      File.WriteAllText(marker + ".shown", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds().ToString());
      CreateWindowExW(0, "STATIC", args[2], 0x10CF0000, 0, 0, 300, 150, Z, Z, Z, Z);
    }
    if (mode == "log") {
      File.WriteAllText(marker + ".shown", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds().ToString());
      File.WriteAllText(args[2], args[3] + "\r\n");
    }
    Thread.Sleep(25000);
    return 0;
  }
}`);
