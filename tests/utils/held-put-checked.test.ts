import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { chmodSync, closeSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { expect, it } from "vitest";
import { HELD_FILES, heldSeam, hold, holdByLooks, type Held } from "../../src/utils/held-files.js";
import { helper } from "../../src/utils/ps-helper.js";

const spike = HELD_FILES
  .replace("bool replace = false) {", "bool replace = false, bool posix = false) {")
  .replace("if (replace) info[0] = 1;", "if (posix) info[0] = 3; else if (replace) info[0] = 1;")
  .replace("(uint)info.Length, 10);", "(uint)info.Length, posix ? 65 : 10);")
  .replace("  public static void Release", String.raw`
  public static string[] SpikeHold(int n, string name, string id, string sha, bool aside) {
    Hold hold = holds[n];
    int error;
    using (SafeFileHandle f = Leaf(hold, name, 0x00110081, 0, 1, out error)) {
      if (f.IsInvalid) throw new Exception("check open: " + error);
      Regular(f, name);
      using (var hash = System.Security.Cryptography.SHA256.Create())
        if (Links(f, name) != 1 || Identity(f, name) != id ||
            BitConverter.ToString(hash.ComputeHash(All(f, name))).Replace("-", "").ToLowerInvariant() != sha)
          throw new Exception("pre-image check failed");
      if (!aside) {
        Pause(true, name);
        return new string[0];
      }
      error = Rename(f, hold, "old-aside");
      if (error != 0) throw new Exception("rename aside: " + error);
      Pause(true, name);
      using (SafeFileHandle staged = Leaf(hold, "publish", 0x00110081, 0, 1, out error)) {
        if (staged.IsInvalid) throw new Exception("stage open: " + error);
        int publish = Rename(staged, hold, name);
        int restore = Rename(f, hold, name);
        return new string[] { publish.ToString(), restore.ToString() };
      }
    }
  }

  public static string SpikeTry(int n, string action, string name) {
    Hold hold = holds[n];
    bool onto = action == "plain" || action == "posix";
    int error;
    uint access = action == "write" || action == "create" ? 0x00100082u : 0x00110080u;
    using (SafeFileHandle f = Leaf(hold, onto ? name + "-incoming" : name, access, 7, action == "create" ? 2u : 1u, out error)) {
      if (f.IsInvalid) return "open " + error;
      if (action == "write") return "ok";
      if (action == "create") {
        byte[] bytes = Encoding.UTF8.GetBytes("third party");
        uint done;
        if (!WriteFile(f, bytes, (uint)bytes.Length, out done, IntPtr.Zero) || done != bytes.Length) throw Fail("create bytes");
        return "ok";
      }
      if (action == "delete") return Dispose(f) ? "ok" : "delete " + Marshal.GetLastWin32Error();
      error = Rename(f, hold, onto ? name : name + "-moved", onto, action == "posix");
      return error == 0 ? "ok" : "rename " + error;
    }
  }

  public static void Release`)
  .replace("      'release'", String.raw`
      'spikeHold' { [Held]::SpikeHold($r.n, $r.name, $r.id, $r.sha, $r.aside) }
      'spikeTry' { [Held]::SpikeTry($r.n, $r.action, $r.name) }
      'release'`);

const loader = `function request($line) { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line)) | ConvertFrom-Json }
& ([scriptblock]::Create((request ([Console]::In.ReadLine())).script))`;

function worker() {
  const h = helper(loader);
  const next = () => h.next(Date.now() + 10_000);
  const send = async (request: object) => {
    if (!(await h.send(request))) throw new Error("spike worker pipe closed");
  };
  const reply = async () => {
    const line = await next();
    if (!line) throw new Error("spike worker did not reply");
    const r = JSON.parse(line) as { v?: string[]; error?: string };
    if (r.error) throw new Error(r.error);
    return r.v ?? [];
  };
  return { h, next, send, reply, async ask(request: object) { await send(request); return reply(); } };
}

it.skipIf(process.platform !== "win32")("H0: tests both rename modes, sharing and the vacated name in two processes", async () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "emcp-h0-")));
  const owner = worker(), peer = worker();
  try {
    await Promise.all([owner, peer].map(async (w) => {
      await w.send({ script: spike });
      expect(await w.next()).toBe("ready");
    }));
    const open = { op: "open", path: dir, from: "", create: false, pin: false, expect: "" };
    const [[, ownerN], [, peerN]] = await Promise.all([owner.ask(open), peer.ask(open)]);
    const put = (name: string, text: string) => writeFileSync(join(dir, name), text, { flag: "wx" });
    const look = (name: string) => owner.ask({ op: "look", n: ownerN, name, data: true });
    const tryPeer = async (action: string, name: string) => (await peer.ask({ op: "spikeTry", n: peerN, action, name }))[0];
    const begin = async (name: string, id: string, aside: boolean) => {
      await owner.send({ op: "spikeHold", n: ownerN, name, id, sha: createHash("sha256").update("checked").digest("hex"), aside });
      expect(await owner.next()).toBe(`paused ${name}`);
    };
    const resume = async () => { await owner.send({}); return owner.reply(); };
    const results = [];
    for (const action of ["write", "away", "delete", "plain", "posix"]) {
      const name = `${action}-locked`, control = `${action}-control`;
      for (const path of [name, control]) {
        put(path, "checked");
        if (action === "plain" || action === "posix") put(`${path}-incoming`, "third party");
      }
      const unlocked = await tryPeer(action, control);
      const before = await look(name);
      await begin(name, before[1], false);
      const locked = await tryPeer(action, name);
      await resume();
      const after = await look(name);
      const unchanged = JSON.stringify(before) === JSON.stringify(after);
      results.push({ action, locked, unlocked, unchanged });
      console.log("H0", JSON.stringify({ action, locked, unlocked, unchanged, before, after }));
    }
    put("vacated", "checked");
    put("publish", "publish bytes");
    const before = await look("vacated");
    await begin("vacated", before[1], true);
    const created = await tryPeer("create", "vacated");
    const [publish, restore] = await resume();
    const after = await look("vacated"), aside = await look("old-aside");
    console.log("H0", JSON.stringify({ action: "vacated", created, publish, restore, after, aside }));
    expect(created).toBe("ok");
    expect(publish).toBe("183");
    expect(restore).toBe("183");
    expect(Buffer.from(after[3], "base64").toString()).toBe("third party");
    expect(aside).toEqual(before);
    for (const { action, locked, unlocked, unchanged } of results) {
      expect(unlocked, `${action}: unlocked control`).toBe("ok");
      expect(locked, `${action}: held`).not.toBe("ok");
      expect(unchanged, `${action}: held name, identity and data`).toBe(true);
    }
  } finally {
    owner.h.close();
    peer.h.close();
    await Promise.all([owner.next(), peer.next()]);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}, 60_000);

const win = process.platform === "win32";
const name = "fixture.txt";
const oldBytes = Buffer.from("checked");
const newBytes = Buffer.from("replacement");
const sha = createHash("sha256").update(oldBytes).digest("hex");
const openRequest = (dir: string) => ({ op: "open", path: dir, from: "", create: false, pin: false, expect: "" });

async function fixture(test: (f: { dir: string; file: string; held: Held; id: string }) => Promise<void>) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "emcp-checked-")));
  const file = join(dir, name);
  let held: Held | undefined;
  try {
    writeFileSync(file, oldBytes, { flag: "wx" });
    held = await hold(dir);
    if (!held) throw new Error("fixture folder is missing");
    const old = await held.look(name, true);
    if (old.kind !== "file") throw new Error("fixture file is missing");
    await test({ dir, file, held, id: old.id });
  } finally {
    heldSeam.paused = undefined;
    heldSeam.lose = undefined;
    await held?.release();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

it.skipIf(!win)("H1: publishes and reads the new bytes, then removes the aside copy on commit", () => fixture(async ({ dir, held, id }) => {
  const r = await held.putChecked(name, newBytes, id, sha);
  expect(r.id).not.toBe(id);
  expect(r.readBack).toEqual(newBytes);
  expect(readdirSync(dir)).toEqual([expect.stringMatching(/^\.emcp-old-/), name]);
  expect(await held.commit()).toEqual([]);
  expect(await held.look(name, true)).toMatchObject({ id: r.id, data: newBytes });
  expect(readdirSync(dir)).toEqual([name]);
}));

it.skipIf(!win)("H1: an empty replacement returns empty read-back bytes", () => fixture(async ({ held, id }) => {
  const empty = Buffer.alloc(0);
  expect((await held.putChecked(name, empty, id, sha)).readBack).toEqual(empty);
  expect(await held.commit()).toEqual([]);
  expect(await held.look(name, true)).toMatchObject({ data: empty });
}));

it.skipIf(!win)("H1: commit reports an undeletable read-only aside file", () => fixture(async ({ dir, file, held, id }) => {
  chmodSync(file, 0o444);
  await held.putChecked(name, newBytes, id, sha);
  const aside = readdirSync(dir).find((n) => n.startsWith(".emcp-old-"))!;
  const path = join(dir, aside);
  expect(await held.commit()).toEqual([`${path} could not be removed`]);
  expect(readFileSync(path)).toEqual(oldBytes);
  chmodSync(path, 0o666);
}));

it.skipIf(!win).each(["same identity, different bytes", "same bytes, different identity"])("H1: rejects %s", (kind) => fixture(async ({ dir, file, held, id }) => {
  if (kind === "same identity, different bytes") writeFileSync(file, "edited");
  else {
    renameSync(file, join(dir, "different-name"));
    writeFileSync(file, oldBytes, { flag: "wx" });
  }
  const before = await held.look(name, true), names = readdirSync(dir);
  expect(before).toMatchObject(kind === "same identity, different bytes" ? { id, data: Buffer.from("edited") } : { id: expect.not.stringMatching(id), data: oldBytes });
  await expect(held.putChecked(name, newBytes, id, sha)).rejects.toThrow("changed");
  expect(await held.look(name, true)).toEqual(before);
  expect(readdirSync(dir)).toEqual(names);
}));

it.skipIf(!win)("H1: refuses a file already open for writing", () => fixture(async ({ dir, file, held, id }) => {
  const fd = openSync(file, "r+");
  try {
    await expect(held.putChecked(name, newBytes, id, sha)).rejects.toThrow("in use");
    expect(readdirSync(dir)).toEqual([name]);
  } finally { closeSync(fd); }
  expect(await held.look(name, true)).toMatchObject({ id, data: oldBytes });
}));

it.skipIf(!win)("H1: a checked hold blocks all five peer operations and still publishes", () => fixture(async ({ dir, held, id }) => {
  const peer = worker();
  const results: string[] = [];
  try {
    await peer.send({ script: spike });
    expect(await peer.next()).toBe("ready");
    const [, n] = await peer.ask(openRequest(dir));
    for (const file of ["plain-control", "posix-control", "write-control", "away-control", "delete-control", `${name}-incoming`, "plain-control-incoming", "posix-control-incoming"])
      writeFileSync(join(dir, file), "peer", { flag: "wx" });
    const actions = ["write", "away", "delete", "plain", "posix"];
    const attempt = async (action: string, target: string) => (await peer.ask({ op: "spikeTry", n, action, name: target }))[0];
    for (const action of actions) expect(await attempt(action, `${action}-control`)).toBe("ok");
    heldSeam.paused = async (point) => {
      if (point.startsWith("after check ")) for (const action of actions) results.push(await attempt(action, name));
    };
    expect((await held.putChecked(name, newBytes, id, sha)).readBack).toEqual(newBytes);
    expect(results).toEqual(["open 32", "open 32", "open 32", "rename 5", "rename 32"]);
    expect(await held.commit()).toEqual([]);
  } finally { peer.h.close(); await peer.next(); }
}));

it.skipIf(!win)("H1: a peer file at the vacated name survives and the old file is named", () => fixture(async ({ dir, file, held, id }) => {
  const other = Buffer.from("third party");
  heldSeam.paused = (point) => { if (point.startsWith("after aside ")) writeFileSync(file, other, { flag: "wx" }); };
  const error = await held.putChecked(name, newBytes, id, sha).catch((e: unknown) => e);
  const aside = readdirSync(dir).find((n) => n.startsWith(".emcp-old-"))!;
  expect(error).toMatchObject({ unsure: true, message: expect.stringContaining(join(dir, aside)) });
  expect(readFileSync(file)).toEqual(other);
  expect(await held.look(aside, true)).toMatchObject({ id, data: oldBytes });
  expect(readdirSync(dir)).toEqual([aside, name]);
}));

it.skipIf(!win)("H1: rollback restores the old identity and bytes", () => fixture(async ({ dir, held, id }) => {
  await held.putChecked(name, newBytes, id, sha);
  expect(await held.rollback()).toEqual([]);
  expect(await held.look(name, true)).toEqual({ kind: "file", id, links: 1, data: oldBytes });
  expect(readdirSync(dir)).toEqual([name]);
}));

it.skipIf(!win)("H1: rollback names the old file when a peer takes the name during undo", () => fixture(async ({ dir, file }) => {
  const w = worker();
  try {
    const script = HELD_FILES.replace("      if (Rename(p.old, hold, p.name)", "      Pause(true, p.name);\n      if (Rename(p.old, hold, p.name)");
    await w.send({ script });
    expect(await w.next()).toBe("ready");
    const [, n] = await w.ask(openRequest(dir));
    const [, id] = await w.ask({ op: "look", n, name, data: true });
    await w.ask({ op: "putChecked", n, name, data: newBytes.toString("base64"), expectId: id, expectSha: sha });
    await w.send({ op: "rollback", n });
    expect(await w.next()).toBe(`paused ${name}`);
    const other = Buffer.from("third party");
    writeFileSync(file, other, { flag: "wx" });
    await w.send({});
    const aside = readdirSync(dir).find((entry) => entry.startsWith(".emcp-old-"))!;
    expect(await w.reply()).toEqual([`${name} could not be restored; the earlier file is at ${join(dir, aside)}`]);
    expect(readFileSync(file)).toEqual(other);
    expect(await w.ask({ op: "look", n, name: aside, data: true })).toEqual(["file", id, "1", oldBytes.toString("base64")]);
  } finally { w.h.close(); await w.next(); }
}));

it.skipIf(!win).each(["junction", "hard link"])("H1: refuses a %s without writing through it", (kind) => fixture(async ({ dir, held, id, file }) => {
  const leaf = join(dir, "link");
  if (kind === "junction") {
    mkdirSync(join(dir, "destination"));
    symlinkSync(join(dir, "destination"), leaf, "junction");
  } else linkSync(file, leaf);
  const names = readdirSync(dir);
  await expect(held.putChecked("link", newBytes, id, sha)).rejects.toThrow(/folder, a link|second hard link/);
  expect(readFileSync(file)).toEqual(oldBytes);
  expect(readdirSync(dir)).toEqual(names);
  if (kind === "junction") expect(readdirSync(join(dir, "destination"))).toEqual([]);
}));

it.skipIf(!win).each(["FAT32", "exFAT", "ReFS", "non-fixed", "unreadable"])("H1: volume query refuses %s before staging", (kind) => fixture(async ({ dir, id, file }) => {
  const w = worker();
  try {
    const script = kind === "unreadable"
      ? HELD_FILES.replace("GetVolumeInformationByHandleW(h,", "GetVolumeInformationByHandleW(new SafeFileHandle(new IntPtr(-1), false),")
      : kind === "non-fixed"
        ? HELD_FILES.replace("GetDriveTypeW(volume.Value) == 3", "4 == 3")
        : HELD_FILES.replace(
          /!GetVolumeInformationByHandleW\(h, IntPtr.Zero, 0, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, fs, 32\)/,
          `fs.Append("${kind}") == null`,
        );
    await w.send({ script });
    expect(await w.next()).toBe("ready");
    const [, n] = await w.ask(openRequest(dir));
    await expect(w.ask({ op: "putChecked", n, name, data: newBytes.toString("base64"), expectId: id, expectSha: sha })).rejects.toThrow("refused: not a local NTFS volume");
    expect(readdirSync(dir)).toEqual([name]);
    expect(readFileSync(file)).toEqual(oldBytes);
  } finally { w.h.close(); await w.next(); }
}));

it.skipIf(!win)("H1: a lost helper reply is unknown, not success", () => fixture(async ({ dir, held, id }) => {
  heldSeam.lose = (command) => command.op === "putChecked";
  await expect(held.putChecked(name, newBytes, id, sha)).rejects.toMatchObject({ unsure: true, message: expect.stringContaining("gave no answer") });
  expect(readdirSync(dir)).toEqual([expect.stringMatching(/^\.emcp-old-/), name]);
}));

it("H1: the off-Windows holder refuses checked replacement", async () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "emcp-looks-")));
  try {
    const held = win ? holdByLooks(dir, {}) : await hold(dir);
    await expect(held!.putChecked(name, newBytes, "", sha)).rejects.toThrow();
    expect(readdirSync(dir)).toEqual([]);
  } finally { rmSync(dir, { recursive: true }); }
});

it.skipIf(!win)("H2: a second process reads only whole images across 50 swaps", () => fixture(async ({ file, held, id }) => {
  const first = Buffer.alloc(65537, 0x35), second = Buffer.alloc(131071, 0x73);
  writeFileSync(file, first);
  const reader = spawn(process.execPath, ["-e", `
    const fs = require("node:fs");
    const [file] = process.argv.slice(1);
    const first = Buffer.alloc(65537, 0x35), second = Buffer.alloc(131071, 0x73);
    const counts = { old: 0, new: 0, missing: 0, sharing: 0, mixed: 0 };
    function sample() {
      let key;
      try {
        const data = fs.readFileSync(file);
        key = data.equals(first) ? "old" : data.equals(second) ? "new" : "mixed";
      } catch (e) {
        key = e.code === "ENOENT" ? "missing" : e.code === "EBUSY" ? "sharing" : e.code;
      }
      counts[key] = (counts[key] || 0) + 1;
      return key;
    }
    const input = require("node:readline").createInterface({ input: process.stdin });
    let interval;
    let backgroundReads = 0;
    const reply = () => console.log(JSON.stringify([sample(), counts, backgroundReads]));
    input.on("line", (command) => {
      if (command === "before") clearInterval(interval);
      if (command === "locked") {
        const firstRead = backgroundReads + 1;
        interval = setInterval(() => {
          sample();
          if (++backgroundReads === firstRead) reply();
        }, 2);
        return;
      }
      reply();
    });
    input.on("close", () => clearInterval(interval));
  `, file], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  const ended = new Promise((done) => reader.once("close", done));
  const lines = createInterface({ input: reader.stdout })[Symbol.asyncIterator]();
  async function sample(command: "before" | "locked" | "sample" = "sample"): Promise<[string, Record<string, number>, number]> {
    reader.stdin.write(`${command}\n`);
    const line = await lines.next();
    if (line.done) throw new Error("reader ended before sample");
    return JSON.parse(line.value);
  }
  try {
    for (let i = 0; i < 50; i++) {
      const even = i % 2 === 0, from = even ? first : second, to = even ? second : first;
      const [before, , previousReads] = await sample("before");
      expect(before).toBe(even ? "old" : "new");
      const paused: string[] = [];
      heldSeam.paused = async (point) => {
        paused.push((await sample(point.startsWith("after check ") ? "locked" : "sample"))[0]);
      };
      const digest = createHash("sha256").update(from).digest("hex");
      let result: Awaited<ReturnType<Held["putChecked"]>>;
      for (let attempt = 1; ; attempt++) {
        try {
          result = await held.putChecked(name, to, id, digest);
          break;
        } catch (e) {
          if (attempt === 10 || !(e instanceof Error) || !e.message.endsWith("is in use")) throw e;
          await wait(50);
        }
      }
      expect(result.readBack).toEqual(to);
      expect(paused).toEqual(["sharing", "missing"]);
      id = result.id;
      expect(await held.commit()).toEqual([]);
      const [after, , backgroundReads] = await sample();
      expect(after).toBe(even ? "new" : "old");
      expect(backgroundReads, "background reads during swap").toBeGreaterThan(previousReads);
    }
    const [, counts, backgroundReads] = await sample();
    console.log("H2", JSON.stringify({ ...counts, backgroundReads }));
    expect(Object.keys(counts).sort()).toEqual(["missing", "mixed", "new", "old", "sharing"]);
    expect(counts.old).toBeGreaterThanOrEqual(50);
    expect(counts.new).toBeGreaterThanOrEqual(50);
    expect(counts.sharing).toBeGreaterThanOrEqual(50);
    expect(counts.missing).toBeGreaterThanOrEqual(50);
    expect(counts.mixed).toBe(0);
  } finally { reader.stdin.end(); await ended; }
}));
