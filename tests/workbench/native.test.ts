import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { spawn } from "node:child_process";
import type { ProbeDeps, Profiles } from "../../src/workbench/native.js";
import type { Instance } from "../../src/utils/instances.js";

const { loadProfiles, probeWorkbench } = await import("../../src/workbench/native.js");
const { pidInstanceFile, workbenchOwnership, writeInstance } = await import("../../src/utils/instances.js");
const { beBefore } = await import("../../src/utils/battleye.js");
const { createHelper } = await import("../../src/watchdog/win-helper.js");
const { peBufferVersion, peFileVersion } = await import("../../src/utils/pe-version.js");

const win = process.platform === "win32";
const root = mkdtempSync(join(tmpdir(), "emcp-nat-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let seq = 0;
const newDir = () => {
  const d = join(root, `d${seq++}`);
  mkdirSync(d);
  return d;
};

const HASH = "AB".repeat(32);
const OTHER = "CD".repeat(32);
const good = () => ({
  exe: "w.exe", version: "1.2.3.4", sha256: HASH, timeDateStamp: 1, sizeOfImage: 4096,
  values: [{ name: "marker", rva: 100, encoding: "ascii", expect: "hello" }],
});
const value = (over: object) => ({ ...good(), values: [{ ...good().values[0], ...over }] });
function folder(files: Record<string, unknown>) {
  const dir = newDir();
  for (const [name, p] of Object.entries(files)) writeFileSync(join(dir, name), typeof p === "string" ? p : JSON.stringify(p));
  return dir;
}

describe("the profile loader (I13)", () => {
  it("loads the shipped 1.9.0.42 profile", () => {
    const { profiles, bad } = loadProfiles();
    expect(bad).toEqual([]);
    expect(profiles.get("A81DD4CA52EBBCA584D56FE4968C4A12F2F80F2AC7A0C0A176B68EA23294C9B6")).toMatchObject({
      version: "1.9.0.42",
      values: [{ rva: 46275384, encoding: "ascii", expect: "Arma Reforger Workbench" }],
    });
  });

  it("accepts a good profile, and a value that ends exactly at sizeOfImage", () => {
    const r = loadProfiles(folder({ "a.json": good(), "b.json": { ...value({ rva: 4091 }), sha256: OTHER } }));
    expect([r.bad, [...r.profiles.keys()]]).toEqual([[], [HASH, OTHER]]);
  });

  const { version: _v, ...noVersion } = good();
  const { name: _n, ...noName } = good().values[0];
  it.each<[string, unknown]>([
    ["missing field", noVersion],
    ["extra field", { ...good(), note: "x" }],
    ["missing value field", { ...good(), values: [noName] }],
    ["extra value field", value({ note: "x" })],
    ["no value", { ...good(), values: [] }],
    ["two values", { ...good(), values: [good().values[0], good().values[0]] }],
    ["non-hex hash", { ...good(), sha256: "Z".repeat(64) }],
    ["short hash", { ...good(), sha256: HASH.slice(2) }],
    ["long hash", { ...good(), sha256: `${HASH}00` }],
    ["negative RVA", value({ rva: -1 })],
    ["fractional RVA", value({ rva: 1.5 })],
    ["string RVA", value({ rva: "100" })],
    ["RVA past the image", value({ rva: 4096 })],
    ["value that ends past the image", value({ rva: 4092 })],
    ["RVA that would overflow", value({ rva: Number.MAX_SAFE_INTEGER })],
    ["sizeOfImage past 32 bits", { ...good(), sizeOfImage: 2 ** 33 }],
    ["empty expect", value({ expect: "" })],
    ["oversized expect", value({ expect: "a".repeat(257) })],
    ["non-ASCII expect", value({ expect: "café" })],
    ["other encoding", value({ encoding: "utf16" })],
    ["not an object", [good()]],
    ["not JSON", "{"],
  ])("ignores and names a profile with a %s", async (_name, profile) => {
    const r = loadProfiles(folder({ "bad.json": profile }));
    expect(r.profiles.size).toBe(0);
    expect(r.bad).toEqual([expect.stringMatching(/^bad\.json: /)]);
  });

  it("takes 256 bytes of expect", () => {
    expect(loadProfiles(folder({ "a.json": value({ expect: "a".repeat(256) }) })).bad).toEqual([]);
  });

  it.each([["a.json", "b.json"], ["b.json", "a.json"]])("ignores both of two profiles with one hash, loaded %s first", (first, second) => {
    const dir = folder({ "a.json": good(), "b.json": { ...good(), sha256: HASH.toLowerCase() }, "c.json": { ...good(), sha256: OTHER } });
    const r = loadProfiles(dir, [first, second, "c.json"]);
    expect([...r.profiles.keys()]).toEqual([OTHER]);
    expect(r.bad.sort()).toEqual(["a.json: the same sha256 as another profile", "b.json: the same sha256 as another profile"]);
  });

  it.each([["a.json", "b.json"], ["b.json", "a.json"]])("counts the hash of a malformed file as a duplicate, loaded %s first (I2)", async (first, second) => {
    const dir = folder({ "a.json": { ...good(), note: "x" }, "b.json": good() });
    const r = loadProfiles(dir, [first, second]);
    expect(r.profiles.size).toBe(0);
    expect(r.bad.sort()).toEqual(["a.json: missing or extra field", "a.json: the same sha256 as another profile", "b.json: the same sha256 as another profile"]);
    if (!win) return;
    const { f, d } = deps({ profiles: r });
    expect(await probeWorkbench(d)).toEqual({ ok: false, text: expect.stringMatching(/^refused: unknown Workbench build /) });
    expect(f.written).toEqual([]);
  });

  it("says that the folder cannot be read", () => {
    expect(loadProfiles(join(root, "none")).bad).toEqual(["the profile folder cannot be read"]);
  });
});

const PID = 4242;
const CREATED = 1_761_890_000_000;
const PORT = 1;
const records = newDir();

function ownership(record: Partial<Instance> | undefined, listeners: string | number[] = [PID]): ProbeDeps["ownership"] {
  const dir = newDir();
  if (record) {
    writeInstance(pidInstanceFile(dir, PID), {
      kind: "workbench", name: "w", pid: PID, port: PORT, created: CREATED, startedAt: CREATED, exe: "w.exe",
      ownerPid: 900, ownerStartedAt: CREATED - 1000, ownerCreated: CREATED - 900, exeSha256: HASH, exeVersion: "1.2.3.4", ...record,
    } as Instance);
  }
  const rows = typeof listeners === "string" ? listeners : JSON.stringify([{ LocalPort: 445, OwningProcess: 4 }, ...listeners.map((p) => ({ LocalPort: PORT, OwningProcess: p }))]);
  return (port) =>
    workbenchOwnership(port, {
      platform: "win32", root: dir, owner: { pid: 900, created: CREATED - 900 },
      listeners: async () => rows, proc: async (pid) => ({ pid, ppid: 1, cmd: "w.exe", created: CREATED }),
    });
}

function fakeHelper() {
  const written: { id: number; verb: string; args: Record<string, unknown> }[] = [];
  const out = new EventEmitter();
  const child = Object.assign(new EventEmitter(), {
    stdin: { writable: true, write: (l: string | Buffer) => {
      if (Buffer.isBuffer(l)) queueMicrotask(() => reply({ ready: createHash("sha256").update(l.subarray(16)).digest("hex") }));
      else written.push(JSON.parse(l));
      return true;
    }, end: () => {}, on: () => {} },
    stdout: out,
    kill: () => true,
  });
  const helper = createHelper({ spawn: (() => child) as unknown as typeof spawn });
  const reply = (r: object) => out.emit("data", Buffer.from(`${JSON.stringify(r)}\n`));
  return { helper, written, reply };
}
const profiles = (): Profiles => loadProfiles(folder({ "p.json": good() }));
const beProbe = (found: string[] | Error) => ({
  services: () => {
    if (found instanceof Error) throw found;
    return found;
  },
  processes: () => [],
  modules: () => [],
  alive: () => true,
});
function deps(over: Partial<ProbeDeps> = {}) {
  const f = fakeHelper();
  return { f, d: { port: PORT, ownership: ownership({}), battleye: () => beBefore(beProbe([])), helper: f.helper, profiles: profiles(), ...over } as ProbeDeps };
}
async function answered(r: { ok: boolean; result?: unknown; error?: string }) {
  const { f, d } = deps();
  const done = probeWorkbench(d);
  await vi.waitFor(() => expect(f.written).toHaveLength(1));
  f.reply({ id: f.written[0].id, ...r });
  return { f, reply: await done };
}

describe.skipIf(!win)("the probe's gates", () => {
  it("sends numbers only and matches the exact bytes (I1)", async () => {
    const { f, reply } = await answered({ ok: true, result: { bytes: Buffer.from("hello").toString("hex").toUpperCase() } });
    expect(f.written[0]).toMatchObject({ verb: "memprobe", args: { pid: PID, created: CREATED, timeDateStamp: 1, sizeOfImage: 4096, rva: 100, length: 5 } });
    expect(Object.values(f.written[0].args).every((v) => typeof v === "number")).toBe(true);
    expect(reply).toEqual({ ok: true, text: "matched 1.2.3.4 (sha256 ABABABAB...), attached read-only, marker at RVA 0x64: expected value read" });
  });

  it("reports other bytes as a mismatch (I11)", async () => {
    const { reply } = await answered({ ok: true, result: { bytes: Buffer.from("hellO").toString("hex") } });
    expect(reply).toEqual({ ok: false, text: "attached, value mismatch at marker" });
  });

  it("takes no reply without all the bytes", async () => {
    const { reply } = await answered({ ok: true, result: { bytes: "6865" } });
    expect(reply).toEqual({ ok: false, text: "refused: the helper reply holds no value" });
  });

  it.each([
    ["I3", "profile mismatch (TimeDateStamp or SizeOfImage in memory differs)"],
    ["I8", "unsupported architecture (the target is not a native AMD64 process)"],
    ["I9", "process changed during the probe"],
    ["I10 open", "OpenProcess failed (Windows error 5)"],
    ["I10 base", "EnumProcessModulesEx failed (Windows error 299)"],
    ["I10 short", "short read 2 of 5 bytes"],
  ])("passes on what the helper refused (%s), once", async (_row, error) => {
    const { f, reply } = await answered({ ok: false, error });
    expect(reply).toEqual({ ok: false, text: `refused: ${error}` });
    expect(f.written).toHaveLength(1);
  });

  const noRequest = async (over: Partial<ProbeDeps>) => {
    const { f, d } = deps(over);
    const reply = await probeWorkbench(d);
    expect(f.written).toEqual([]);
    expect(reply.ok).toBe(false);
    return reply.text;
  };

  it("refuses a hash with no profile, and names an ignored profile (I2, I13)", async () => {
    expect(await noRequest({ ownership: ownership({ exeSha256: OTHER }) })).toBe(`refused: unknown Workbench build (sha256 ${OTHER}, version 1.2.3.4): no native profile`);
    const bad = loadProfiles(folder({ "p.json": { ...good(), extra: 1 } }));
    expect(await noRequest({ profiles: bad })).toBe(
      `refused: unknown Workbench build (sha256 ${HASH}, version 1.2.3.4): no native profile\nIgnored profile(s): p.json: missing or extra field.`
    );
  });

  it("refuses another file version under the profile's hash (I3)", async () => {
    expect(await noRequest({ ownership: ownership({ exeVersion: "1.2.3.5" }) })).toMatch(/^refused: profile mismatch /);
  });

  it.each<[string, Partial<Instance>]>([
    ["no exeSha256", { exeSha256: undefined }],
    ["no exeVersion", { exeVersion: undefined }],
    ["a short hash", { exeSha256: "AB" }],
    ["a hash that is no string", { exeSha256: 5 as unknown as string }],
    ["a malformed version", { exeVersion: "1.2" }],
  ])("refuses a record with %s, which still means owned (I4b)", async (_name, record) => {
    const own = ownership(record);
    expect((await own(PORT)).state).toBe("owned");
    expect(await noRequest({ ownership: own })).toBe("refused: no launch evidence: restart Workbench through the MCP");
  });

  it.each<[string, ProbeDeps["ownership"], RegExp]>([
    ["no record", ownership(undefined), /no launch record/],
    ["a record for another port", ownership({ port: 2 }), /not for port 1/],
    ["several listeners", ownership({}, [PID, 77]), /^refused: ambiguous: PIDs/],
    ["an unreadable listener table", ownership({}, ""), /listener read failed/],
    ["an unavailable identity", ownership({ created: CREATED + 1 }), /start time differs/],
  ])("refuses a foreign Workbench with %s (I5)", async (_name, own, why) => {
    const text = await noRequest({ ownership: own });
    expect(text).toMatch(/^refused: /);
    expect(text).toMatch(why);
  });

  it("says not running when a good listener read shows nothing on the port (I6)", async () => {
    expect(await noRequest({ ownership: ownership({}, []) })).toBe("not running: nothing listens on port 1");
  });

  it.each<[string, string[] | Error, string]>([
    ["a service that is not stopped", ["BEService"], "refused: BattlEye is running (service BEService)"],
    ["a failed query", new Error("no list"), "refused: The BattlEye check could not run (no list)"],
  ])("refuses with %s (I7)", async (_name, found, text) => {
    expect(await noRequest({ battleye: () => beBefore(beProbe(found)) })).toBe(text);
  });

  it.each<[string, string[] | Error]>([["on", ["BEService"]], ["unreadable", new Error("no list")]])(
    "sends nothing for a queued probe when BattlEye is %s at dispatch (I7)",
    async (_name, later) => {
      let state: string[] | Error = [];
      const gate = vi.fn(() => beBefore(beProbe(state)));
      const { f, d } = deps({ battleye: gate });
      const first = f.helper.foreground();
      const probe = probeWorkbench(d);
      await new Promise((r) => setTimeout(r, 50));
      expect([f.written.map((w) => w.verb), gate.mock.calls.length]).toEqual([["foreground"], 0]);
      state = later;
      f.reply({ id: f.written[0].id, ok: true, result: {} });
      await first;
      expect(await probe).toMatchObject({ ok: false, text: expect.stringMatching(/^refused: (BattlEye is running|The BattlEye check could not run)/) });
      expect([f.written.map((w) => w.verb), gate.mock.calls.length]).toEqual([["foreground"], 1]);
    }
  );
});

describe.skipIf(!win)("the version of the held bytes", () => {
  let real: Buffer, version: string | undefined, info: number, length: number, sizeAt: number, string: number;
  beforeAll(() => {
    real = readFileSync(process.execPath);
    version = peFileVersion(process.execPath);
    info = real.lastIndexOf(Buffer.from("VS_VERSION_INFO", "utf16le")) - 6;
    length = real.readUInt16LE(info);
    const pe = real.readUInt32LE(0x3c);
    const sections = Array.from({ length: real.readUInt16LE(pe + 6) }, (_, i) => pe + 24 + real.readUInt16LE(pe + 20) + 40 * i);
    const s = sections.find((h) => info >= real.readUInt32LE(h + 20) && info < real.readUInt32LE(h + 20) + real.readUInt32LE(h + 16))!;
    const entry = Buffer.alloc(8);
    entry.writeUInt32LE(real.readUInt32LE(s + 12) + info - real.readUInt32LE(s + 20), 0);
    entry.writeUInt32LE(length, 4);
    sizeAt = real.indexOf(entry, real.readUInt32LE(s + 20)) + 4;
    string = real.indexOf(Buffer.from("FileVersion\0", "utf16le"), info) - 6;
  });
  const changed = (change: (b: Buffer) => void) => {
    const b = Buffer.from(real);
    change(b);
    return peBufferVersion(b);
  };

  it("reads what the file read reads", () => {
    expect([version, sizeAt > 4, string > info]).toEqual([expect.stringMatching(/^\d+(\.\d+){3}$/), true, true]);
    expect(peBufferVersion(real)).toBe(version);
  });

  it.each<[string, (b: Buffer) => void]>([
    ["a resource size of 0, the old bytes still there", (b) => b.writeUInt32LE(0, sizeAt)],
    ["a resource size of 4294967295, the old bytes still there", (b) => b.writeUInt32LE(0xffffffff, sizeAt)],
    ["a resource size under the fields read", (b) => b.writeUInt32LE(55, sizeAt)],
    ["a resource size under its own length", (b) => b.writeUInt32LE(length - 1, sizeAt)],
    ["a resource length that runs past its size", (b) => b.writeUInt16LE(0xffff, info)],
    ["a root length of 0", (b) => b.writeUInt16LE(0, info)],
    ["a root value length of 0", (b) => b.writeUInt16LE(0, info + 2)],
    ["a root value length under the fields read", (b) => b.writeUInt16LE(15, info + 2)],
    ["a root value length past the resource", (b) => b.writeUInt16LE(length, info + 2)],
    ["a child length past the resource", (b) => b.writeUInt16LE(length, info + 40 + 52)],
    ["a string length too small for its key", (b) => b.writeUInt16LE(8, string)],
    ["a string value length past the string", (b) => b.writeUInt16LE(0x1000, string + 2)],
    ["a string value length that cuts the version short", (b) => b.writeUInt16LE(3, string + 2)],
  ])("gives no version for %s", (_name, change) => {
    expect(changed(change)).toBeUndefined();
  });

  it("gives no version for a buffer that ends inside the resource", () => {
    expect(peBufferVersion(real.subarray(0, info + length - 2))).toBeUndefined();
  });
});

describe.skipIf(!win)("the wb_native_probe tool", () => {
  it("asks the ownership of the configured port with the client's reads and answers a refusal as an error", async () => {
    const { registerWbNative } = await import("../../src/tools/wb-native.js");
    let handler!: () => Promise<{ isError?: boolean; content: { text: string }[] }>;
    const client = { ownerProbe: { platform: "win32", listeners: async () => JSON.stringify([{ LocalPort: 445, OwningProcess: 4 }]) } };
    registerWbNative(
      { registerTool: (n: string, _d: unknown, h: typeof handler) => { if (n === "wb_native_probe") handler = h; } } as never,
      { workbenchPort: 7 } as never,
      client as never
    );
    expect(await handler()).toEqual({ content: [{ type: "text", text: "not running: nothing listens on port 7" }], isError: true });
  });
});
