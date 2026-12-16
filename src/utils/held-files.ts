import { createHash } from "node:crypto";
import { appendFileSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { MCP_HOME } from "../config.js";
import { helper } from "./ps-helper.js";
import { overwriteInPlace } from "./rewrite-file.js";

export const HELD_FILES = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;
public class Linked : Exception { public Linked(string m) : base(m) { } }
public class Unsure : Exception { public Unsure(string m) : base(m) { } }
public static class Held {
  [StructLayout(LayoutKind.Sequential)] struct INFO { public uint attrs, c1, c2, a1, a2, w1, w2, volume, sizeHigh, sizeLow, links, indexHigh, indexLow; }
  [StructLayout(LayoutKind.Sequential)] struct TAG { public uint attrs, tag; }
  [StructLayout(LayoutKind.Sequential)] struct FILEID { public ulong volume, low, high; }
  [StructLayout(LayoutKind.Sequential)] struct NAME { public ushort Length, MaximumLength; public IntPtr Buffer; }
  [StructLayout(LayoutKind.Sequential)] struct OBJECT { public int Length; public IntPtr RootDirectory, ObjectName; public uint Attributes; public IntPtr SecurityDescriptor, SecurityQualityOfService; }
  [StructLayout(LayoutKind.Sequential)] struct IOSB { public IntPtr Status, Information; }
  [DllImport("ntdll.dll")] static extern int NtCreateFile(out IntPtr h, uint access, ref OBJECT o, out IOSB io, IntPtr allocation, uint attributes, uint share, uint disposition, uint options, IntPtr ea, uint eaLength);
  [DllImport("ntdll.dll")] static extern int NtSetInformationFile(SafeFileHandle h, out IOSB io, byte[] info, uint length, int cls);
  [DllImport("ntdll.dll")] static extern int RtlNtStatusToDosError(int status);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern SafeFileHandle CreateFileW(string p, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern uint GetFinalPathNameByHandleW(SafeFileHandle h, StringBuilder p, uint length, uint flags);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint GetFileType(SafeFileHandle h);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetFileInformationByHandle(SafeFileHandle h, out INFO i);
  [DllImport("kernel32.dll", SetLastError = true, EntryPoint = "GetFileInformationByHandleEx")] static extern bool GetTag(SafeFileHandle h, int cls, out TAG i, uint size);
  [DllImport("kernel32.dll", SetLastError = true, EntryPoint = "GetFileInformationByHandleEx")] static extern bool GetId(SafeFileHandle h, int cls, out FILEID i, uint size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetFileInformationByHandle(SafeFileHandle h, int cls, byte[] i, uint size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetFileTime(SafeFileHandle h, IntPtr creation, ref long access, ref long write);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool ReadFile(SafeFileHandle h, byte[] b, uint n, out uint done, IntPtr overlapped);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool WriteFile(SafeFileHandle h, byte[] b, uint n, out uint done, IntPtr overlapped);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetFilePointerEx(SafeFileHandle h, long distance, out long position, uint method);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)] static extern bool GetVolumeInformationByHandleW(SafeFileHandle h, IntPtr name, uint nameLength, IntPtr serial, IntPtr maxComponent, IntPtr flags, StringBuilder fs, uint fsLength);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)] static extern uint GetDriveTypeW(string root);

  const uint FOLDER = 0x1000A1;
  const uint OPTIONS = 0x00204020;

  class Put_ { public string name, backup; public SafeFileHandle file, old; }
  class Hold { public string dir; public List<SafeFileHandle> handles = new List<SafeFileHandle>(); public SafeFileHandle top, staged, guard; public List<Put_> puts = new List<Put_>(); }
  static Dictionary<int, Hold> holds = new Dictionary<int, Hold>();
  static int last;

  static Exception Fail(string what) { return new Exception(what + " (Windows error " + Marshal.GetLastWin32Error() + ")"); }
  static string Join(string dir, string name) { return dir.TrimEnd('\\') + "\\" + name; }
  static void Plain(string name) {
    if (name.Length == 0 || name == "." || name == ".." || name.IndexOfAny(new char[] { '\\', '/', ':', '*', '?', '"', '<', '>', '|' }) >= 0 || name.EndsWith(".") || name.EndsWith(" "))
      throw new Exception("not a plain file name: " + name);
  }
  static string[] Parts(string path) {
    if (path.Length < 3 || !char.IsLetter(path[0]) || path[1] != ':' || path[2] != '\\') throw new Linked(path + " is not a local drive path");
    string[] parts = path.Substring(3).Split(new char[] { '\\' }, StringSplitOptions.RemoveEmptyEntries);
    foreach (string p in parts) Plain(p);
    return parts;
  }

  static SafeFileHandle At(SafeFileHandle parent, string name, uint access, uint share, uint disposition, uint options, out int error) {
    Plain(name);
    IntPtr text = Marshal.StringToHGlobalUni(name), named = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(NAME)));
    try {
      NAME n = new NAME();
      n.Length = n.MaximumLength = (ushort)(name.Length * 2);
      n.Buffer = text;
      Marshal.StructureToPtr(n, named, false);
      OBJECT o = new OBJECT();
      o.Length = Marshal.SizeOf(typeof(OBJECT));
      o.RootDirectory = parent.DangerousGetHandle();
      o.ObjectName = named;
      o.Attributes = 0x40;
      IOSB io;
      IntPtr h;
      int status = NtCreateFile(out h, access, ref o, out io, IntPtr.Zero, 0x80, share, disposition, options, IntPtr.Zero, 0);
      error = status < 0 ? RtlNtStatusToDosError(status) : 0;
      return new SafeFileHandle(status < 0 ? new IntPtr(-1) : h, true);
    } finally {
      Marshal.FreeHGlobal(named);
      Marshal.FreeHGlobal(text);
    }
  }
  static uint Attributes(SafeFileHandle h, string path) {
    TAG t;
    if (!GetTag(h, 9, out t, 8)) throw new Linked("the attributes of " + path + " could not be read (Windows error " + Marshal.GetLastWin32Error() + ")");
    return t.attrs;
  }
  static string Identity(SafeFileHandle h, string path) {
    FILEID id;
    if (!GetId(h, 18, out id, 24)) throw Fail(path + " could not be identified");
    return id.volume.ToString("x") + ":" + id.high.ToString("x16") + id.low.ToString("x16");
  }
  static void Regular(SafeFileHandle h, string path) {
    uint a = Attributes(h, path);
    if (GetFileType(h) != 1 || (a & 0x410) != 0) throw new Linked(path + " is a folder, a link or not a disk file");
  }
  static uint Links(SafeFileHandle h, string path) {
    INFO i;
    if (!GetFileInformationByHandle(h, out i)) throw Fail(path + " could not be read");
    return i.links;
  }
  static bool Dispose(SafeFileHandle h) { return SetFileInformationByHandle(h, 4, new byte[] { 1 }, 1); }
  static int Rename(SafeFileHandle h, Hold hold, string to, bool replace = false) {
    Plain(to);
    byte[] name = Encoding.Unicode.GetBytes(to);
    int at = IntPtr.Size * 2 + 4;
    byte[] info = new byte[at + name.Length + 2];
    if (replace) info[0] = 1;
    BitConverter.GetBytes(hold.top.DangerousGetHandle().ToInt64()).CopyTo(info, IntPtr.Size);
    BitConverter.GetBytes(name.Length).CopyTo(info, IntPtr.Size * 2);
    name.CopyTo(info, at);
    IOSB io;
    int status = NtSetInformationFile(h, out io, info, (uint)info.Length, 10);
    return status < 0 ? RtlNtStatusToDosError(status) : 0;
  }
  static SafeFileHandle Leaf(Hold hold, string name, uint access, uint share, uint disposition, out int error) {
    return At(hold.top, name, access, share, disposition, OPTIONS, out error);
  }
  static void Pause(bool pause, string path) {
    if (!pause) return;
    Console.Out.WriteLine("paused " + path);
    Console.In.ReadLine();
  }
  static void Pin(Hold hold) {
    int error;
    SafeFileHandle p = At(hold.top, ".emcp-pin-" + Guid.NewGuid().ToString("N"), 0x40110000, 0, 2, 0x00201060, out error);
    if (p.IsInvalid) throw new Exception("no file could be held in " + hold.dir + " (Windows error " + error + ")");
    hold.handles.Add(p);
  }
  static string Drop(Hold hold) {
    if (hold.staged == null) return "";
    bool gone = Dispose(hold.staged);
    hold.staged.Close();
    hold.staged = null;
    return gone ? "" : "; the temporary file could not be removed and is left in " + hold.dir;
  }
  static void Close(Hold hold) {
    Drop(hold);
    foreach (Put_ p in hold.puts) { p.file.Close(); if (p.old != null) p.old.Close(); }
    for (int i = hold.handles.Count - 1; i >= 0; i--) hold.handles[i].Close();
  }
  static void Take(Hold hold, SafeFileHandle h, string path, bool links, string[] expected, List<string> chain) {
    hold.handles.Add(h);
    uint a = Attributes(h, path);
    if (links && (a & 0x400) != 0) throw new Linked(path + " is a junction, link or other reparse point");
    if ((a & 0x10) == 0) throw new Exception(path + " is not a folder");
    string id = Identity(h, path);
    if (chain.Count < expected.Length && expected[chain.Count] != id) throw new Linked(path + " is not the folder that was checked");
    chain.Add(id);
    hold.top = h;
    hold.dir = path;
  }

  public static string Attrs(string path) {
    Parts(path);
    using (SafeFileHandle h = CreateFileW(@"\\?\" + path, 0x80, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
      if (h.IsInvalid) {
        int e = Marshal.GetLastWin32Error();
        if (e == 2 || e == 3) return "-1";
        throw new Linked("the attributes of " + path + " could not be read (Windows error " + e + ")");
      }
      return Attributes(h, path).ToString();
    }
  }

  public static string[] Open(string path, string from, bool create, bool pin, string expect, bool pause) {
    string[] parts = Parts(path), expected = expect.Length > 0 ? expect.Split(',') : new string[0];
    int trusted = from.Length == 0 ? -1 : from.TrimEnd('\\').Length;
    List<string> chain = new List<string>();
    Hold hold = new Hold();
    bool kept = false;
    try {
      string dir = path.Substring(0, 3);
      SafeFileHandle h = CreateFileW(@"\\?\" + dir, FOLDER, 3, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
      if (h.IsInvalid) throw Fail(dir + " could not be held");
      Take(hold, h, dir, trusted < 0, expected, chain);
      StringBuilder final = new StringBuilder(32768);
      uint length = GetFinalPathNameByHandleW(h, final, 32768, 0);
      if (length == 0 || length >= 32768 || !string.Equals(final.ToString(), @"\\?\" + dir, StringComparison.OrdinalIgnoreCase))
        throw new Linked(dir + " is not a plain local drive (" + final + ")");
      foreach (string part in parts) {
        string next = Join(hold.dir, part);
        int error;
        h = At(hold.top, part, FOLDER, 3, 1, OPTIONS, out error);
        if (h.IsInvalid && (error == 2 || error == 3)) {
          if (!create) return new string[] { "missing", next };
          if (chain.Count < expected.Length) throw new Linked(next + " is not the folder that was checked (it is gone)");
          Pause(pause, next);
          h = At(hold.top, part, FOLDER, 3, 2, OPTIONS | 1, out error);
          if (h.IsInvalid && error == 183) h = At(hold.top, part, FOLDER, 3, 1, OPTIONS, out error);
          if (h.IsInvalid) throw new Exception(next + " could not be created (Windows error " + error + ")");
        } else if (h.IsInvalid) throw new Exception(next + " could not be held (Windows error " + error + ")");
        Take(hold, h, next, trusted < 0 || next.Length > trusted, expected, chain);
      }
      if (chain.Count < expected.Length) throw new Linked(path + " is not the folder that was checked");
      if (pin) { Pause(pause, path); Pin(hold); }
      holds[++last] = hold;
      kept = true;
      return new string[] { "ok", last.ToString(), string.Join(",", chain.ToArray()) };
    } finally { if (!kept) Close(hold); }
  }

  static byte[] All(SafeFileHandle f, string path) {
    MemoryStream all = new MemoryStream();
    byte[] buffer = new byte[65536];
    uint done;
    do {
      if (!ReadFile(f, buffer, 65536, out done, IntPtr.Zero)) throw Fail(path + " could not be read");
      all.Write(buffer, 0, (int)done);
    } while (done > 0);
    return all.ToArray();
  }

  public static string[] Look(int n, string name, bool data) {
    Hold hold = holds[n];
    int error;
    string path = Join(hold.dir, name);
    using (SafeFileHandle f = Leaf(hold, name, data ? 0x00100081u : 0x00100080u, 7, 1, out error)) {
      if (f.IsInvalid) {
        if (error == 2) return new string[] { "missing" };
        throw new Exception(path + " could not be opened (Windows error " + error + ")");
      }
      if (GetFileType(f) != 1 || (Attributes(f, path) & 0x410) != 0) return new string[] { "other" };
      return new string[] { "file", Identity(f, path), Links(f, path).ToString(), data ? Convert.ToBase64String(All(f, path)) : "" };
    }
  }

  public static void Guard(int n, string name) {
    Hold hold = holds[n];
    if (hold.guard != null) throw new Exception("a junction guard is already held");
    int error;
    SafeFileHandle f = Leaf(hold, name, 0x00100081, 3, 1, out error);
    try {
      if (f.IsInvalid) throw new Exception("the junction guard could not be opened (Windows error " + error + ")");
      Regular(f, name);
      if (Links(f, name) != 1) throw new Linked("the junction guard has a second hard link");
      hold.handles.Add(f);
      hold.guard = f;
    } finally { if (hold.guard != f) f.Close(); }
  }

  public static string[] ReadMarker(int n, string expected, uint size) {
    SafeFileHandle f = holds[n].guard;
    Regular(f, ".emcp-lane");
    INFO i;
    if (!GetFileInformationByHandle(f, out i)) throw Fail("the marker could not be identified");
    string id = i.volume.ToString() + ":" + (((ulong)i.indexHigh << 32) | i.indexLow).ToString();
    if (id != expected || i.links != 1 || i.sizeHigh != 0 || i.sizeLow != size || size > 32)
      throw new Linked("the marker changed");
    byte[] bytes = new byte[32];
    uint done;
    if (!ReadFile(f, bytes, 32, out done, IntPtr.Zero)) throw Fail("the marker could not be read");
    return new string[] { id, done.ToString(), Convert.ToBase64String(bytes, 0, (int)done) };
  }

  public static string Make(int n, string name) {
    Hold hold = holds[n];
    int error;
    using (SafeFileHandle d = At(hold.top, name, FOLDER, 3, 2, OPTIONS | 1, out error)) {
      if (d.IsInvalid) {
        if (error == 183 || error == 80) return "";
        throw new Exception(Join(hold.dir, name) + " could not be created (Windows error " + error + ")");
      }
      return Identity(d, Join(hold.dir, name));
    }
  }

  public static string[] Inspect(int n, string name, bool digest) {
    Hold hold = holds[n];
    int error;
    string path = Join(hold.dir, name);
    using (SafeFileHandle f = Leaf(hold, name, digest ? 0x00100081u : 0x00100080u, digest ? 1u : 7u, 1, out error)) {
      if (f.IsInvalid) {
        if (error == 2) return new string[0];
        throw new Exception(path + " could not be opened (Windows error " + error + ")");
      }
      Regular(f, path);
      INFO info;
      if (!GetFileInformationByHandle(f, out info)) throw Fail(path + " could not be read");
      if (info.links != 1) throw new Linked(path + " has a second hard link");
      string size = (((ulong)info.sizeHigh << 32) | info.sizeLow).ToString();
      if (!digest) return new string[] { size };
      using (var hash = System.Security.Cryptography.SHA256.Create()) {
        byte[] buffer = new byte[65536];
        uint done;
        while (true) {
          if (!ReadFile(f, buffer, (uint)buffer.Length, out done, IntPtr.Zero)) throw Fail(path + " could not be read");
          if (done == 0) break;
          hash.TransformBlock(buffer, 0, (int)done, buffer, 0);
        }
        hash.TransformFinalBlock(buffer, 0, 0);
        return new string[] { size, BitConverter.ToString(hash.Hash).Replace("-", "").ToLowerInvariant() };
      }
    }
  }

  public static void Abandon(int n) {
    string left = Drop(holds[n]);
    if (left.Length > 0) throw new Unsure(left);
  }

  public static void Delete(int n, string name, string id) {
    Hold hold = holds[n];
    if (!Regex.IsMatch(name, @"\AEMCP_.*\.c(\.meta)?\z", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)) throw new Exception("it is not a handler file name");
    if (id.Length == 0) throw new Exception("no identity was given for it");
    string path = Join(hold.dir, name);
    int error;
    using (SafeFileHandle f = Leaf(hold, name, 0x00110080, 0, 1, out error)) {
      if (f.IsInvalid) {
        if (error == 2) throw new Exception("it is no longer there");
        if (error == 32) throw new Exception("another program has it open");
        throw new Exception("it could not be opened (Windows error " + error + ")");
      }
      Regular(f, path);
      if (Identity(f, path) != id) throw new Exception("it is not the file that was checked");
      if (!Dispose(f)) throw Fail("it could not be removed");
    }
    using (SafeFileHandle f = Leaf(hold, name, 0x00100080, 7, 1, out error)) {
      if (error != 2) throw new Unsure("its removal could not be confirmed");
    }
  }

  public static void Put(int n, string name, byte[] data, string old) {
    Hold hold = holds[n];
    Plain(name);
    string temp = ".emcp-tmp-" + Guid.NewGuid().ToString("N"), path = Join(hold.dir, name), backup = null;
    int error;
    SafeFileHandle file = Leaf(hold, temp, 0x40110080, 0, 2, out error), aside = null;
    if (file.IsInvalid) throw new Exception("a temporary file could not be created in " + hold.dir + " (Windows error " + error + ")");
    try {
      uint done;
      if (!WriteFile(file, data, (uint)data.Length, out done, IntPtr.Zero) || done != data.Length) throw Fail(path + " could not be written");
      if (old.Length > 0) {
        SafeFileHandle f = Leaf(hold, name, 0x00110080, 0, 1, out error);
        if (f.IsInvalid) throw new Exception(path + " could not be opened (Windows error " + error + ")");
        try {
          Regular(f, path);
          if (Identity(f, path) != old) throw new Exception(path + " is not the file that was checked; it is kept");
          string b = ".emcp-old-" + Guid.NewGuid().ToString("N");
          error = Rename(f, hold, b);
          if (error != 0) throw new Exception(path + " could not be moved aside (Windows error " + error + ")");
          aside = f;
          backup = b;
        } finally { if (aside == null) f.Close(); }
      }
      error = Rename(file, hold, name);
      if (error != 0) throw new Exception(error == 183 || error == 80 ? "another file is at " + path + "; it is kept" : path + " could not be put in place (Windows error " + error + ")");
    } catch (Exception x) {
      Dispose(file);
      file.Close();
      if (aside != null) {
        bool back = Rename(aside, hold, name) == 0;
        aside.Close();
        if (!back) throw new Exception(x.Message + "; the earlier " + name + " could not be put back and is at " + Join(hold.dir, backup));
      }
      throw;
    }
    Put_ p = new Put_();
    p.name = name; p.backup = backup; p.file = file; p.old = aside;
    hold.puts.Add(p);
  }

  static bool LocalNtfs(SafeFileHandle h) {
    StringBuilder fs = new StringBuilder(32), path = new StringBuilder(32768);
    if (!GetVolumeInformationByHandleW(h, IntPtr.Zero, 0, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, fs, 32) || fs.ToString() != "NTFS") return false;
    uint length = GetFinalPathNameByHandleW(h, path, 32768, 1);
    if (length == 0 || length >= 32768) return false;
    Match volume = Regex.Match(path.ToString(), @"\A\\\\\?\\Volume\{[0-9a-fA-F-]{36}\}\\");
    return volume.Success && GetDriveTypeW(volume.Value) == 3;
  }

  public static string[] PutChecked(int n, string name, byte[] data, string expectId, string expectSha, bool pause) {
    Hold hold = holds[n];
    Plain(name);
    if (!LocalNtfs(hold.top)) throw new Exception("refused: not a local NTFS volume");
    string path = Join(hold.dir, name);
    string backup = ".emcp-old-" + Guid.NewGuid().ToString("N"), temp = ".emcp-tmp-" + Guid.NewGuid().ToString("N");
    int error;
    SafeFileHandle old = Leaf(hold, name, 0x00110081, 0, 1, out error), file = null;
    bool aside = false, published = false;
    try {
      if (old.IsInvalid) throw new Exception(error == 2 ? path + " changed" : error == 32 ? path + " is in use" : path + " could not be opened (Windows error " + error + ")");
      Regular(old, path);
      if (Links(old, path) != 1) throw new Linked(path + " has a second hard link");
      using (var hash = System.Security.Cryptography.SHA256.Create())
        if (Identity(old, path) != expectId || BitConverter.ToString(hash.ComputeHash(All(old, path))).Replace("-", "").ToLowerInvariant() != expectSha)
          throw new Exception(path + " changed");
      Pause(pause, "after check " + path);

      file = Leaf(hold, temp, 0xC0110080, 0, 2, out error);
      if (file.IsInvalid) throw new Exception(path + " could not be staged (Windows error " + error + ")");
      uint done;
      if (!WriteFile(file, data, (uint)data.Length, out done, IntPtr.Zero) || done != data.Length) throw Fail(path + " could not be written");
      error = Rename(old, hold, backup);
      if (error != 0) throw new Exception(path + " could not be moved aside (Windows error " + error + ")");
      aside = true;
      Pause(pause, "after aside " + path);
      error = Rename(file, hold, name);
      if (error != 0) throw new Exception(error == 183 || error == 80 ? "another file is at " + path + "; it is kept" : path + " could not be put in place (Windows error " + error + ")");
      hold.puts.Add(new Put_ { name = name, backup = backup, file = file, old = old });
      published = true;
      long position;
      if (!SetFilePointerEx(file, 0, out position, 0)) throw Fail(path + " could not be rewound for read-back");
      return new string[] { Identity(file, path), Convert.ToBase64String(All(file, path)) };
    } catch (Exception x) {
      if (published) throw new Unsure(x.Message + "; the replacement was published but not verified");
      string left = "";
      bool tempLeft = file != null && !file.IsInvalid && !Dispose(file);
      if (tempLeft) left += "; the temporary file is at " + Join(hold.dir, temp);
      if (aside) {
        int restore = Rename(old, hold, name);
        if (restore != 0) left += "; the earlier file is at " + Join(hold.dir, backup) + " (restore Windows error " + restore + ")";
        else left += "; the earlier file was put back at " + path;
        if (restore != 0) throw new Unsure(x.Message + left);
      }
      if (tempLeft) throw new Unsure(x.Message + left);
      if (left.Length != 0) throw new Exception(x.Message + left);
      throw;
    } finally {
      if (!published) { if (file != null) file.Close(); old.Close(); }
    }
  }

  public static void Stage(int n) {
    Hold hold = holds[n];
    if (hold.staged != null) throw new Exception("a file is already being written in " + hold.dir);
    int error;
    SafeFileHandle f = Leaf(hold, ".emcp-tmp-" + Guid.NewGuid().ToString("N"), 0x40110080, 0, 2, out error);
    if (f.IsInvalid) throw new Exception("a temporary file could not be created in " + hold.dir + " (Windows error " + error + ")");
    hold.staged = f;
  }

  public static void Fill(int n, byte[] data) {
    Hold hold = holds[n];
    uint done;
    if (!WriteFile(hold.staged, data, (uint)data.Length, out done, IntPtr.Zero) || done != data.Length) {
      Exception x = Fail("the file in " + hold.dir + " could not be written");
      string left = Drop(hold);
      if (left.Length > 0) throw new Unsure(x.Message + left);
      throw x;
    }
  }

  public static string Publish(int n, string name, bool replace, long access, long write) {
    Hold hold = holds[n];
    if (access != 0 && !SetFileTime(hold.staged, IntPtr.Zero, ref access, ref write)) {
      Exception x = Fail("the times of the new " + name + " could not be set");
      throw new Exception(x.Message + Drop(hold));
    }
    string id = Identity(hold.staged, name);
    int error = Rename(hold.staged, hold, name, replace);
    if (error != 0) {
      string left = Drop(hold);
      bool taken = error == 183 || error == 80;
      string why = taken ? "another file is at " + Join(hold.dir, name) : Join(hold.dir, name) + " could not be put in place (Windows error " + error + ")";
      if (left.Length > 0) throw new Unsure(why + left);
      if (taken && !replace) return "taken";
      throw new Exception(why);
    }
    hold.staged.Close();
    hold.staged = null;
    return id;
  }

  public static string[] Commit(int n) {
    Hold hold = holds[n];
    List<string> left = new List<string>();
    foreach (Put_ p in hold.puts) {
      p.file.Close();
      if (p.old == null) continue;
      if (!Dispose(p.old)) left.Add(Join(hold.dir, p.backup) + " could not be removed");
      p.old.Close();
    }
    hold.puts.Clear();
    return left.ToArray();
  }

  public static string[] Rollback(int n) {
    Hold hold = holds[n];
    List<string> left = new List<string>();
    for (int i = hold.puts.Count - 1; i >= 0; i--) {
      Put_ p = hold.puts[i];
      bool gone = Dispose(p.file);
      p.file.Close();
      if (!gone) left.Add(Join(hold.dir, p.name) + " could not be removed");
      if (p.old == null) continue;
      if (Rename(p.old, hold, p.name) != 0) left.Add(p.name + " could not be restored; the earlier file is at " + Join(hold.dir, p.backup));
      p.old.Close();
    }
    hold.puts.Clear();
    return left.ToArray();
  }

  public static string Append(int n, string name, string line, string comment, string expect) {
    Hold hold = holds[n];
    string path = Join(hold.dir, name);
    int error;
    SafeFileHandle f = Leaf(hold, name, 0x00100085, 0, expect.Length > 0 ? 1u : 2u, out error);
    if (f.IsInvalid) throw new Exception(error == 183 ? path + " appeared after it was checked" : path + " could not be opened (Windows error " + error + ")");
    using (f) {
      Regular(f, path);
      if (expect.Length > 0 && Identity(f, path) != expect) throw new Exception(path + " is not the file that was checked");
      if (Links(f, path) != 1) throw new Linked(path + " has a second hard link");
      string text = Encoding.UTF8.GetString(All(f, path));
      foreach (string l in text.Split('\n')) if (l.TrimEnd('\r') == line) return "present";
      string nl = text.Contains("\r\n") ? "\r\n" : "\n";
      byte[] add = new UTF8Encoding(false).GetBytes((text.Length > 0 && !text.EndsWith("\n") ? nl : "") + comment + nl + line + nl);
      uint done;
      if (!WriteFile(f, add, (uint)add.Length, out done, IntPtr.Zero) || done != add.Length) throw new Unsure(path + " could not be written completely");
      return "added";
    }
  }

  static SafeFileHandle Existing(Hold hold, string name, uint access, uint share) {
    string path = Join(hold.dir, name);
    int error;
    SafeFileHandle f = Leaf(hold, name, access, share, 1, out error);
    if (f.IsInvalid && error == 2) {
      f = Leaf(hold, name, access, share, 2, out error);
      if (f.IsInvalid && error == 183) f = Leaf(hold, name, access, share, 1, out error);
    }
    if (f.IsInvalid) throw new Exception(path + " could not be opened (Windows error " + error + ")");
    try {
      Regular(f, path);
      if (Links(f, path) != 1) throw new Linked(path + " has a second hard link");
    } catch { f.Close(); throw; }
    return f;
  }

  public static void Add(int n, string name, byte[] data) {
    Hold hold = holds[n];
    using (SafeFileHandle f = Existing(hold, name, 0x00100084, 3)) {
      uint done;
      if (!WriteFile(f, data, (uint)data.Length, out done, IntPtr.Zero) || done != data.Length) throw new Unsure(Join(hold.dir, name) + " could not be written completely");
    }
  }

  public static void Keep(int n, string name) {
    Hold hold = holds[n];
    hold.handles.Add(Existing(hold, name, 0x00100081, 3));
  }

  public static string Remove(int n, string name, string sha, string id, string kind, string ino) {
    Hold hold = holds[n];
    string path = Join(hold.dir, name);
    int error;
    using (SafeFileHandle f = Leaf(hold, name, 0x00110081, sha.Length > 0 || id.Length > 0 || kind.Length > 0 || ino.Length > 0 ? 1u : 7u, 1, out error)) {
      if (f.IsInvalid) {
        if (error == 2) return "missing";
        throw new Exception(path + " could not be opened (Windows error " + error + ")");
      }
      if (id.Length > 0 && Identity(f, path) != id) return "changed";
      if (kind == "link" && (Attributes(f, path) & 0x400) == 0) return "changed";
      if (kind == "folder" && (Attributes(f, path) & 0x410) != 0x10) return "changed";
      if (ino.Length > 0) {
        INFO info;
        if (!GetFileInformationByHandle(f, out info)) throw Fail(path + " could not be identified");
        if (kind.Length == 0 && (Attributes(f, path) & 0x410) != 0) return "changed";
        if ((((ulong)info.indexHigh << 32) | info.indexLow).ToString() != ino) return "changed";
      }
      if (sha.Length > 0) {
        if (GetFileType(f) != 1 || (Attributes(f, path) & 0x410) != 0) return "changed";
        using (var hash = System.Security.Cryptography.SHA256.Create())
          if (BitConverter.ToString(hash.ComputeHash(All(f, path))).Replace("-", "").ToLowerInvariant() != sha) return "changed";
      }
      if (!Dispose(f)) throw Fail(path + " could not be removed");
    }
    return "removed";
  }

  public static void Move(int n, string name, int m, string to) {
    Hold hold = holds[n];
    string path = Join(hold.dir, name);
    int error;
    using (SafeFileHandle f = Leaf(hold, name, 0x00110080, 7, 1, out error)) {
      if (f.IsInvalid) throw new Exception(path + " could not be opened (Windows error " + error + ")");
      Regular(f, path);
      error = Rename(f, holds[m], to);
      if (error != 0) throw new Exception(path + " could not be renamed to " + Join(holds[m].dir, to) + " (Windows error " + error + ")");
    }
  }

  public static string Touch(int n, string name) {
    Hold hold = holds[n];
    int error;
    using (SafeFileHandle f = Leaf(hold, name, 0x00100181, 0, 1, out error)) {
      if (f.IsInvalid) return "skipped";
      if (GetFileType(f) != 1 || (Attributes(f, name) & 0x410) != 0 || Links(f, name) != 1) return "skipped";
      long now = DateTime.UtcNow.ToFileTimeUtc();
      return SetFileTime(f, IntPtr.Zero, ref now, ref now) ? "touched" : "skipped";
    }
  }

  public static void Release(int n) {
    Hold hold;
    if (holds.TryGetValue(n, out hold)) { holds.Remove(n); Close(hold); }
  }
}
'@
[Console]::Out.WriteLine('ready')
while ($null -ne ($line = [Console]::In.ReadLine())) {
  try {
    $r = request $line
    $v = switch ($r.op) {
      'attrs' { [Held]::Attrs($r.path) }
      'open' { [Held]::Open($r.path, $r.from, $r.create, $r.pin, $r.expect, [bool]$r.pause) }
      'look' { [Held]::Look($r.n, $r.name, $r.data) }
      'guard' { [Held]::Guard($r.n, $r.name) }
      'readMarker' { [Held]::ReadMarker($r.n, $r.id, $r.size) }
      'make' { [Held]::Make($r.n, $r.name) }
      'inspect' { [Held]::Inspect($r.n, $r.name, [bool]$r.digest) }
      'abandon' { [Held]::Abandon($r.n) }
      'del' { [Held]::Delete($r.n, $r.name, $r.id) }
      'put' { [Held]::Put($r.n, $r.name, [Convert]::FromBase64String($r.data), $r.old) }
      'putChecked' { [Held]::PutChecked($r.n, $r.name, [Convert]::FromBase64String($r.data), $r.expectId, $r.expectSha, [bool]$r.pause) }
      'stage' { [Held]::Stage($r.n) }
      'fill' { [Held]::Fill($r.n, [Convert]::FromBase64String($r.data)) }
      'publish' { [Held]::Publish($r.n, $r.name, [bool]$r.replace, [long]$r.access, [long]$r.write) }
      'add' { [Held]::Add($r.n, $r.name, [Convert]::FromBase64String($r.data)) }
      'keep' { [Held]::Keep($r.n, $r.name) }
      'remove' { [Held]::Remove($r.n, $r.name, [string]$r.sha, [string]$r.id, [string]$r.kind, [string]$r.ino) }
      'move' { [Held]::Move($r.n, $r.name, $r.m, $r.to) }
      'append' { [Held]::Append($r.n, $r.name, $r.line, $r.comment, $r.expect) }
      'touch' { [Held]::Touch($r.n, $r.name) }
      'commit' { [Held]::Commit($r.n) }
      'rollback' { [Held]::Rollback($r.n) }
      'release' { [Held]::Release($r.n) }
      default { throw 'unknown request' }
    }
    $o = @{ v = @($v | Where-Object { $null -ne $_ }) }
  } catch {
    $x = $_.Exception
    while ($x.InnerException) { $x = $x.InnerException }
    $o = @{ error = $x.Message; kind = $x.GetType().Name }
  }
  [Console]::Out.WriteLine((ConvertTo-Json -Compress -InputObject $o))
}
`;

const LOADER = `function request($line) { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line)) | ConvertFrom-Json }
& ([scriptblock]::Create((request ([Console]::In.ReadLine())).script))`;

export class LinkRefused extends Error {}
export class HeldError extends Error {
  constructor(message: string, readonly unsure = false) {
    super(message);
  }
}

export interface Command {
  op: "attrs" | "open" | "look" | "guard" | "readMarker" | "make" | "inspect" | "abandon" | "del" | "put" | "putChecked" | "stage" | "fill" | "publish" | "append" | "add" | "keep" | "remove" | "move" | "touch" | "commit" | "rollback" | "release";
  [key: string]: unknown;
}

export const heldSeam: {
  before?: (command: Command, kill: () => Promise<void>) => unknown;
  paused?: (path: string) => unknown;
  lose?: (command: Command) => boolean;
  guardRead?: (id: string, bytes: number) => void;
  looks?: boolean;
} = {};

const REPLY_MS = 60_000;
const PART = 4 * 1024 * 1024;
const IDLE_MS = 8_000;

interface Worker {
  h: ReturnType<typeof helper>;
  ready: Promise<boolean>;
  queue: Promise<unknown>;
  holds: number;
  idle?: ReturnType<typeof setTimeout>;
}
let worker: Worker | undefined;

function startWorker(): Worker {
  const h = helper(LOADER);
  const ready = h.send({ script: HELD_FILES }).then(async (sent) => sent && (await h.next(Date.now() + REPLY_MS)) === "ready");
  return { h, ready, queue: Promise.resolve(), holds: 0 };
}

function retire(w: Worker): void {
  clearTimeout(w.idle);
  if (worker === w) worker = undefined;
}

function idle(w: Worker): void {
  if (worker !== w || w.holds !== 0) return;
  clearTimeout(w.idle);
  w.idle = setTimeout(() => {
    retire(w);
    w.h.close();
  }, IDLE_MS);
}

function ask(w: Worker, command: Command): Promise<string[]> {
  const result = w.queue.then(async () => {
    clearTimeout(w.idle);
    try {
      if (!(await w.ready)) {
        w.h.kill();
        retire(w);
        throw new HeldError("the file holder did not start");
      }
      await heldSeam.before?.(command, async () => {
        w.h.kill();
        while (!w.h.ended()) await new Promise((r) => setTimeout(r, 20));
      });
      if (!w.h.alive() || !(await w.h.send(heldSeam.paused ? { ...command, pause: true } : command))) {
        retire(w);
        throw new HeldError("the file holder had ended before the request reached it");
      }
      let line = await w.h.next(Date.now() + REPLY_MS);
      while (line?.startsWith("paused ")) {
        await heldSeam.paused?.(line.slice(7));
        await w.h.send({});
        line = await w.h.next(Date.now() + REPLY_MS);
      }
      if (heldSeam.lose?.(command)) line = undefined;
      if (line === undefined) {
        w.h.kill();
        retire(w);
        throw new HeldError("the file holder took the request and gave no answer", true);
      }
      const reply = JSON.parse(line) as { v?: string[]; error?: string; kind?: string };
      if (reply.error === undefined) return reply.v ?? [];
      if (reply.kind === "Linked") throw new LinkRefused(reply.error);
      throw new HeldError(reply.error, reply.kind === "Unsure");
    } finally {
      idle(w);
    }
  });
  w.queue = result.catch(() => {});
  return result;
}

export type Entry = { kind: "missing" } | { kind: "other" } | { kind: "file"; id: string; links: number; data: Buffer };
type Removal = { id?: string; kind?: "link" | "folder"; ino?: string };

export interface Held {
  readonly id: string;
  look(name: string, data?: boolean): Promise<Entry>;
  guard(name: string): Promise<void>;
  readMarker(id: string, size: number): Promise<Buffer>;
  inspect(name: string, digest?: boolean): Promise<{ size: number; sha?: string } | undefined>;
  make(name: string): Promise<string | undefined>;
  createChunks(name: string, chunks: Iterable<Buffer>): Promise<boolean>;
  del(name: string, id: string): Promise<void>;
  put(name: string, data: Buffer, old?: string): Promise<void>;
  putChecked(name: string, data: Buffer, expectId: string, expectSha: string): Promise<{ id: string; readBack: Buffer }>;
  create(name: string, data: Buffer): Promise<boolean>;
  createIdentified(name: string, data: Buffer): Promise<string | undefined>;
  replace(name: string, data: Buffer, times?: { access: string; write: string }): Promise<void>;
  add(name: string, data: Buffer): Promise<void>;
  keep(name: string): Promise<void>;
  remove(name: string, sha?: string, expected?: Removal): Promise<"removed" | "missing" | "changed">;
  move(name: string, to: Held, toName: string): Promise<void>;
  append(name: string, line: string, comment: string, expect: string): Promise<"added" | "present">;
  touch(name: string): Promise<boolean>;
  commit(): Promise<string[]>;
  rollback(): Promise<string[]>;
  release(): Promise<void>;
}

export interface HoldOptions {
  from?: string;
  create?: boolean;
  pin?: boolean;
  expect?: string;
}

export async function hold(path: string, o: HoldOptions = {}): Promise<Held | undefined> {
  if (process.platform !== "win32") return holdByLooks(resolve(path), o);
  const w = worker?.h.alive() ? worker : (worker = startWorker());
  w.holds++;
  const drop = () => {
    w.holds--;
    idle(w);
  };
  let reply: string[];
  try {
    reply = await ask(w, { op: "open", path: resolve(path), from: o.from ?? "", create: !!o.create, pin: !!o.pin, expect: o.expect ?? "" });
  } catch (e) {
    drop();
    throw e;
  }
  if (reply[0] !== "ok") {
    drop();
    return undefined;
  }
  const n = Number(reply[1]);
  let released = false;
  const act = (command: Command) => ask(w, { ...command, n });
  function* parts(data: Buffer) {
    for (let i = 0; i < data.length; i += PART) yield data.subarray(i, i + PART);
  }
  const staged = async (name: string, chunks: Iterable<Buffer>, more: Record<string, unknown>) => {
    await act({ op: "stage", name });
    try {
      for (const chunk of chunks) {
        if (chunk.length > PART) throw new HeldError("the file chunk is too large");
        await act({ op: "fill", data: chunk.toString("base64") });
      }
    } catch (e) {
      await act({ op: "abandon" }).catch((drop: unknown) => {
        throw new HeldError(`${e instanceof Error ? e.message : e}; staging cleanup could not be confirmed (${drop instanceof Error ? drop.message : drop})`, true);
      });
      throw e;
    }
    const result = (await act({ op: "publish", name, ...more }))[0];
    return result === "taken" ? undefined : result;
  };
  const held: Held & { n: number } = {
    n,
    id: reply[2],
    async look(name, data = false) {
      const [kind, id, links, bytes] = await act({ op: "look", name, data });
      if (kind !== "file") return kind === "missing" ? { kind: "missing" } : { kind: "other" };
      return { kind, id, links: Number(links), data: Buffer.from(bytes ?? "", "base64") };
    },
    guard: async (name) => void (await act({ op: "guard", name })),
    async readMarker(id, size) {
      const [seen, count, bytes] = await act({ op: "readMarker", id, size });
      heldSeam.guardRead?.(seen, Number(count));
      if (Number(count) !== size) throw new HeldError("the marker size changed");
      return Buffer.from(bytes, "base64");
    },
    async inspect(name, digest) {
      const [size, sha] = await act({ op: "inspect", name, digest });
      return size === undefined ? undefined : { size: Number(size), sha };
    },
    make: async (name) => (await act({ op: "make", name }))[0] || undefined,
    createChunks: async (name, chunks) => !!(await staged(name, chunks, {})),
    del: async (name, id) => void (await act({ op: "del", name, id })),
    put: async (name, data, old) => void (await act({ op: "put", name, data: data.toString("base64"), old: old ?? "" })),
    async putChecked(name, data, expectId, expectSha) {
      const [id, bytes] = await act({ op: "putChecked", name, data: data.toString("base64"), expectId, expectSha });
      if (!id || bytes === undefined) throw new HeldError("the file holder did not confirm the replacement", true);
      return { id, readBack: Buffer.from(bytes, "base64") };
    },
    create: async (name, data) => !!(await staged(name, parts(data), {})),
    createIdentified: (name, data) => staged(name, parts(data), {}),
    replace: async (name, data, times) => void (await staged(name, parts(data), { replace: true, ...times })),
    add: async (name, data) => void (await act({ op: "add", name, data: data.toString("base64") })),
    keep: async (name) => void (await act({ op: "keep", name })),
    remove: async (name, sha, expected) => (await act({ op: "remove", name, sha, ...expected }))[0] as "removed" | "missing" | "changed",
    move: async (name, to, toName) => void (await act({ op: "move", name, m: (to as Held & { n: number }).n, to: toName })),
    append: async (name, line, comment, expect) => ((await act({ op: "append", name, line, comment, expect }))[0] === "added" ? "added" : "present"),
    touch: async (name) => (await act({ op: "touch", name }))[0] === "touched",
    commit: () => act({ op: "commit" }),
    rollback: () => act({ op: "rollback" }),
    async release() {
      if (released) return;
      released = true;
      w.holds--;
      await act({ op: "release" }).catch(() => {});
    },
  };
  return held;
}

export async function attributesOf(path: string): Promise<number | undefined> {
  if (process.platform !== "win32") {
    const st = lstatSync(path, { throwIfNoEntry: false });
    return st && (st.isSymbolicLink() ? 0x400 : st.isDirectory() ? 0x10 : 0x80);
  }
  const w = worker?.h.alive() ? worker : (worker = startWorker());
  const value = Number((await ask(w, { op: "attrs", path: resolve(path) }))[0]);
  return value < 0 ? undefined : value;
}

const REPARSE = 0x400;

export async function holdBelow(home: string, parts: string[], attributes = attributesOf): Promise<{ dir: string; held: Held }> {
  const root = realpathSync.native(dirname(home));
  let dir = root;
  for (const part of [basename(home), ...parts]) {
    dir = join(dir, part);
    let value: number | undefined;
    try {
      value = await attributes(dir);
    } catch (e) {
      throw new LinkRefused(`refused: the attributes of ${dir} cannot be read (${e instanceof Error ? e.message : e})`);
    }
    if (value !== undefined && value & REPARSE) throw new LinkRefused(`refused: ${dir} is a junction, link or other reparse point`);
  }
  const held = await hold(dir, { from: root, create: true, pin: true }).catch((e) => {
    throw e instanceof LinkRefused ? new LinkRefused(`refused: ${e.message}`) : e;
  });
  if (!held) throw new HeldError(`${dir} could not be made`);
  return { dir, held };
}

const NO_BOUND_WRITES = "handler files and the git exclude are only written or deleted on Windows, where every folder can be held; nothing was changed by this";

export function assertHeldWrites(): void {
  if (process.platform !== "win32") throw new HeldError(NO_BOUND_WRITES);
}

export function holdByLooks(path: string, o: HoldOptions): Held | undefined {
  const root = parse(path).root;
  const chain: string[] = [];
  const expected = o.expect ? o.expect.split(",") : [];
  let dir = root;
  for (const part of ["", ...relative(root, path).split(sep).filter(Boolean)]) {
    dir = join(dir, part);
    let st = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
    if (!st) {
      if (!o.create) return undefined;
      mkdirSync(dir);
      st = lstatSync(dir, { bigint: true });
    }
    if (st.isSymbolicLink() && (!o.from || dir.length > o.from.length)) throw new LinkRefused(`${dir} is a junction, link or other reparse point`);
    if (!st.isSymbolicLink() && !st.isDirectory()) throw new HeldError(`${dir} is not a folder`);
    const id = `${st.dev}:${st.ino}`;
    if (chain.length < expected.length && expected[chain.length] !== id) throw new LinkRefused(`${dir} is not the folder that was checked`);
    chain.push(id);
  }
  const refuse = async (): Promise<never> => {
    throw new HeldError(NO_BOUND_WRITES);
  };
  return {
    id: chain.join(","),
    guard: refuse,
    readMarker: refuse,
    async inspect(name, digest) {
      const file = join(path, name);
      plain(file);
      let fd: number;
      try {
        fd = noFollow(file, constants.O_RDONLY);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw e;
      }
      try {
        assertPlainFd(file, fd);
        const { size } = fstatSync(fd);
        return { size, sha: digest ? hashFileChunks(fd, size) : undefined };
      } finally {
        closeSync(fd);
      }
    },
    make: refuse,
    createChunks: refuse,
    async look(name, data = false) {
      const file = join(path, name);
      const st = lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (!st) return { kind: "missing" };
      if (!st.isFile()) return { kind: "other" };
      return { kind: "file", id: `${st.dev}:${st.ino}`, links: Number(st.nlink), data: data ? readFileSync(file) : Buffer.alloc(0) };
    },
    del: refuse,
    put: refuse,
    putChecked: refuse,
    create: refuse,
    createIdentified: refuse,
    replace: refuse,
    add: refuse,
    keep: refuse,
    remove: refuse,
    move: refuse,
    append: refuse,
    touch: async () => false,
    commit: async () => [],
    rollback: async () => [],
    async release() {},
  };
}

const holds = () => process.platform === "win32" && !heldSeam.looks;

export function inHome(path: string): boolean {
  const rel = relative(MCP_HOME, resolve(path));
  return !isAbsolute(rel) && rel.split(sep)[0] !== "..";
}

export type CrashRoot = { path: string; from?: string };

export function classifyCrashRoot(configured: string): CrashRoot {
  const home = resolve(MCP_HOME);
  const from = realpathSync.native(dirname(home));
  const physicalHome = join(from, basename(home));
  const stat = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
  const entry = stat(physicalHome);
  const profile = stat(from)!;
  type Id = Pick<typeof profile, "dev" | "ino">;
  const same = (a: Id, b?: Id) => b !== undefined && a.dev === b.dev && a.ino === b.ino;
  let target = entry;
  if (entry?.isSymbolicLink()) {
    try {
      target = stat(realpathSync.native(physicalHome));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      target = undefined;
    }
  }
  const path = resolve(configured);
  const drive = parse(path).root;
  const parts = path.slice(drive.length).split(sep).filter(Boolean);
  let actual = realpathSync.native(drive);
  let spelling = drive;
  for (const [i, part] of parts.entries()) {
    spelling = join(spelling, part);
    const current = stat(spelling);
    const rest = parts.slice(i + 1);
    if (!current) {
      const fold = (s: string) => process.platform === "win32" ? s.toLowerCase() : s;
      if (!entry && same(stat(actual)!, profile) && fold(part) === fold(basename(home))) return { path: join(physicalHome, ...rest), from };
      return { path: join(actual, part, ...rest) };
    }
    if (same(current, entry)) return { path: join(physicalHome, ...rest), from };
    actual = realpathSync.native(spelling);
    for (let ancestor = actual; ; ancestor = dirname(ancestor)) {
      const st = stat(ancestor);
      if (!st?.isDirectory()) throw new HeldError(`${ancestor} is not a folder`);
      if (same(st, target)) return { path: join(physicalHome, relative(ancestor, actual), ...rest), from };
      if (dirname(ancestor) === ancestor) break;
    }
  }
  return { path: actual };
}

export async function holdCrashFolder(root: CrashRoot, dir: string, create = false, expect?: string): Promise<Held | undefined> {
  const options = { from: root.from, create, expect };
  return holds() ? hold(dir, options) : holdByLooks(dir, options);
}

export const canHoldCrashFolders = holds;

export function* fileChunks(fd: number, size: number): Iterable<Buffer> {
  const bytes = Buffer.allocUnsafe(256 * 1024);
  let total = 0;
  for (;;) {
    const n = readSync(fd, bytes, 0, bytes.length, null);
    if (!n) break;
    total += n;
    if (total > size) break;
    yield bytes.subarray(0, n);
  }
  if (total !== size || fstatSync(fd).size !== size) throw new HeldError("the source file changed size while it was read");
}

export function hashFileChunks(fd: number, size: number): string {
  const hash = createHash("sha256");
  for (const chunk of fileChunks(fd, size)) hash.update(chunk);
  return hash.digest("hex");
}

const refusal = (e: unknown): never => {
  throw e instanceof LinkRefused ? new LinkRefused(`refused: ${e.message}`) : e;
};

async function inFolder<T>(dir: string, fn: (held: Held, real: string) => T | Promise<T>, o: { create?: boolean; pin?: boolean } = { create: true }): Promise<T | undefined> {
  const above = dirname(MCP_HOME);
  const trusted = realpathSync.native(above);
  const real = join(trusted, relative(above, resolve(dir)));
  let held: Held | undefined;
  try {
    held = holds() ? await hold(real, { ...o, from: trusted }) : holdByLooks(real, { ...o, from: trusted });
  } catch (e) {
    return refusal(e);
  }
  if (!held) return undefined;
  try {
    return await fn(held, real);
  } catch (e) {
    return refusal(e);
  } finally {
    await held.release();
  }
}

function plain(file: string): void {
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (st && (!st.isFile() || st.nlink > 1)) throw new LinkRefused(`${file} is a link, a folder or has a second hard link`);
}

export function homeMkdir(dir: string): void | Promise<void> {
  if (!inHome(dir)) return void mkdirSync(dir, { recursive: true });
  return inFolder(dir, () => {});
}

export function homeHeld<T>(dir: string, fn: (held?: Held) => T | Promise<T>): T | Promise<T> {
  if (!inHome(dir)) return fn();
  return inFolder(dir, (held) => fn(held), { create: true, pin: true }) as Promise<T>;
}

export function homeOpen<T>(file: string, fn: () => T): T | Promise<T> {
  if (!inHome(file)) return fn();
  return inFolder(dirname(file), async (held) => {
    if (holds()) await held.keep(basename(file));
    else plain(file);
    return fn();
  }) as Promise<T>;
}

export async function createIn(held: Held, dir: string, name: string, bytes: Buffer): Promise<boolean> {
  return !!(await createIdentifiedIn(held, dir, name, bytes));
}

export async function createIdentifiedIn(held: Held, dir: string, name: string, bytes: Buffer): Promise<string | undefined> {
  if (holds()) return held.createIdentified(name, bytes);
  let fd: number;
  try {
    fd = openSync(join(dir, name), "wx");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return undefined;
    throw e;
  }
  try {
    writeFileSync(fd, bytes);
    const st = fstatSync(fd, { bigint: true });
    return `${st.dev}:${st.ino}`;
  } finally {
    closeSync(fd);
  }
}

export async function removeIn(held: Held, dir: string, name: string, sha?: string, expected?: Removal): Promise<"removed" | "missing" | "changed"> {
  if (holds()) return held.remove(name, sha, expected);
  const path = join(dir, name);
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return "missing";
  if (expected) return "changed";
  if (sha !== undefined && (!st.isFile() || sha256(readFileSync(path)) !== sha)) return "changed";
  unlinkSync(path);
  return "removed";
}

export function homeWriteExclusive(file: string, data: string | Buffer, mode?: number): boolean | Promise<boolean> {
  const exclusive = (path: string) => {
    try {
      writeFileSync(path, data, { flag: "wx", mode });
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw e;
    }
  };
  if (!inHome(file)) return exclusive(file);
  return inFolder(dirname(file), (held, real) => (holds() ? held.create(basename(file), Buffer.from(data)) : exclusive(join(real, basename(file))))) as Promise<boolean>;
}

const filetime = (ns: bigint) => String(ns / 100n + 116_444_736_000_000_000n);

export function homeReplace(file: string, data: string | Buffer, o: { keepTimes?: boolean; outside?: () => void } = {}): void | Promise<void> {
  if (!inHome(file)) return o.outside ? o.outside() : overwriteInPlace(file, data);
  return inFolder(dirname(file), async (held, real) => {
    const target = join(real, basename(file));
    const st = lstatSync(target, { bigint: true, throwIfNoEntry: false });
    if (st && !st.isFile()) throw new LinkRefused(`${target} is a junction, link or folder`);
    if (o.keepTimes && !st) throw new HeldError(`${target} is missing, so it is not recreated`);
    const times = o.keepTimes && st ? { access: filetime(st.atimeNs), write: filetime(st.mtimeNs) } : undefined;
    if (holds()) return held.replace(basename(file), Buffer.from(data), times);
    const temp = `${target}.${process.pid}-${Math.random().toString(36).slice(2)}.tmp`;
    writeFileSync(temp, data, { flag: "wx" });
    try {
      if (st && o.keepTimes) (await import("node:fs")).utimesSync(temp, st.atime, st.mtime);
      renameSync(temp, target);
    } catch (e) {
      rmSync(temp, { force: true });
      throw e;
    }
  }) as Promise<void>;
}

export function homeAppend(file: string, data: string): void | Promise<void> {
  if (!inHome(file)) return appendFileSync(file, data);
  return inFolder(dirname(file), (held, real) => {
    if (holds()) return held.add(basename(file), Buffer.from(data));
    const target = join(real, basename(file));
    const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    let fd: number;
    try {
      fd = openSync(target, flags | constants.O_CREAT | constants.O_EXCL);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      fd = noFollow(target, flags);
    }
    try {
      assertPlainFd(target, fd);
      writeSync(fd, data);
    } finally {
      closeSync(fd);
    }
  }) as Promise<void>;
}

function noFollow(file: string, flags: number): number {
  try {
    return openSync(file, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ELOOP") throw new LinkRefused(`${file} is a symbolic link`);
    throw e;
  }
}

function assertPlainFd(file: string, fd: number): void {
  const st = fstatSync(fd);
  if (!st.isFile() || st.nlink !== 1) throw new LinkRefused(`${file} is not a regular file with one link`);
}

export function homeRead(file: string): Promise<Buffer | undefined> {
  return inFolder(dirname(file), async (held, real) => {
    const name = basename(file);
    if (holds()) {
      const entry = await held.look(name, true);
      if (entry.kind === "missing") return undefined;
      if (entry.kind !== "file" || entry.links !== 1) throw new LinkRefused(`${file} is not a regular file with one link`);
      return entry.data;
    }
    let fd: number;
    try {
      fd = noFollow(join(real, name), constants.O_RDONLY);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw e;
    }
    try {
      assertPlainFd(file, fd);
      return readFileSync(fd);
    } finally {
      closeSync(fd);
    }
  }, {});
}

export const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

export function homeRemove(path: string, sha?: string, expected?: Removal): boolean | Promise<boolean> {
  const byPath = (target: string) => {
    const st = lstatSync(target, { throwIfNoEntry: false });
    if (!st) return true;
    if (expected?.kind === "folder" && !st.isDirectory()) return false;
    if (expected && expected.kind !== "folder") return false;
    if (sha !== undefined && (!st.isFile() || sha256(readFileSync(target)) !== sha)) return false;
    if (st.isDirectory()) rmdirSync(target);
    else unlinkSync(target);
    return true;
  };
  if (!inHome(path)) {
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (sha !== undefined && st && (!st.isFile() || sha256(readFileSync(path)) !== sha)) return false;
    if (st?.isDirectory()) rmdirSync(path);
    else rmSync(path, { force: true });
    return true;
  }
  return inFolder(dirname(path), async (held, real) => (holds() ? (await held.remove(basename(path), sha, expected)) !== "changed" : byPath(join(real, basename(path)))), {}).then((r) => r ?? true);
}

export function homeRename(from: string, to: string): void | Promise<void> {
  const byPath = (a: string, b: string) => {
    if (existsSync(b)) throw new HeldError(`another file is at ${b}`);
    renameSync(a, b);
  };
  if (!inHome(from) && !inHome(to)) return byPath(from, to);
  if (!inHome(from) || !inHome(to)) throw new HeldError(`${from} is not renamed to ${to}: only one of them is in the MCP data folder`);
  return inFolder(dirname(from), (source, a) =>
    inFolder(dirname(to), (target, b) =>
      holds() ? source.move(basename(from), target, basename(to)) : byPath(join(a, basename(from)), join(b, basename(to))))) as Promise<void>;
}
