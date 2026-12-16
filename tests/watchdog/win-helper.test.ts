import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync, rmSync } from "node:fs";
import { rmSync as cleanFixture } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import type { spawn as Spawn } from "node:child_process";
import type { DialogFacts } from "../../src/dialogs/policy.js";
import type { HelperWin, UiNode } from "../../src/watchdog/win-helper.js";

const mocked = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", async (orig) => ({ ...(await orig<typeof import("node:child_process")>()), spawn: mocked.spawn }));
const home = vi.hoisted(() => ({ dir: "" }));
vi.mock("node:os", async (orig) => {
  const m = await orig<typeof import("node:os")>();
  const { mkdtempSync } = await import("node:fs");
  const { join } = await import("node:path");
  home.dir = mkdtempSync(join(m.tmpdir(), "emcp helper h\u00f6me-"));
  return { ...m, homedir: () => home.dir };
});
vi.mock("node:fs", async (orig) => {
  const m = await orig<typeof import("node:fs")>();
  const spied = ["existsSync", "lstatSync", "mkdirSync", "openSync", "readdirSync", "readFileSync", "renameSync", "rmdirSync", "rmSync", "statSync", "unlinkSync", "writeFileSync"] as const;
  return { ...m, ...Object.fromEntries(spied.map((k) => [k, vi.fn(m[k] as (...a: unknown[]) => unknown)])), realpathSync: Object.assign(vi.fn(m.realpathSync), { native: vi.fn(m.realpathSync.native) }) };
});
const realFs = await vi.importActual<typeof import("node:fs")>("node:fs");
const { spawn: realSpawn } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
const { createHelper, psArgs, HELPER_SCRIPT, HELPER_LOADER, START_MS, WALK_SCRIPT, SIZE_SCRIPT, PRESS_SCRIPT, IDLE_MS, TIMEOUT_MS, MAX_REPLY_BYTES, KNOWN_IMAGES, MAX_RUNTIME_ID, MAX_IMAGES, MAX_IMAGE_NAME } = await import("../../src/watchdog/win-helper.js");
const { probeDialogs, probeTitles, startProbe } = await import("../../src/watchdog/probe.js");
const { processRecord, processInfoAsync } = await import("../../src/utils/process.js");
const { pidInstanceFile, WORKBENCH_INSTANCES } = await import("../../src/utils/instances.js");
type ProcessRecord = import("../../src/utils/process.js").ProcessRecord;
const { hashBody, readTree, readWindow, windowFault } = await import("../../src/dialogs/model.js");
const { loadPolicy } = await import("../../src/dialogs/policy.js");
const { judge } = await import("../../src/dialogs/verdict.js");
const HERE = (file: string) => ({ real: file });

type Req = { id: number; verb: string; args: Record<string, unknown> };
type Answer = (r: Req) => object | undefined;

const frameOf = (script: string | Buffer) => {
  const bytes = Buffer.from(script);
  return Buffer.concat([Buffer.from(String(bytes.length).padStart(16, "0")), bytes]);
};
const readyLine = (frame: Buffer) => `{"ready":"${createHash("sha256").update(frame.subarray(16)).digest("hex")}"}`;

function fake(answer: Answer, { ready = true } = {}) {
  const children: (EventEmitter & { stdin: PassThrough; stdout: PassThrough; kill: ReturnType<typeof vi.fn>; unref: ReturnType<typeof vi.fn>; frame: Buffer })[] = [];
  const requests: Req[] = [];
  const spawn = vi.fn((_exe: string, _args: string[], _o: object) => {
    const c = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: vi.fn(), unref: vi.fn(), frame: Buffer.alloc(0) as Buffer });
    const write = c.stdin.write;
    c.stdin.write = ((frame: Buffer) => {
      c.stdin.write = write;
      c.frame = frame;
      if (ready) queueMicrotask(() => c.stdout.write(`${readyLine(frame)}\n`));
      return true;
    }) as typeof write;
    createInterface({ input: c.stdin }).on("error", () => {}).on("line", (line) => {
      const req = JSON.parse(line) as Req;
      requests.push(req);
      const result = answer(req);
      if (result) c.stdout.write(`noise\n${JSON.stringify({ id: req.id, ok: true, result })}\n`);
    });
    children.push(c);
    return c;
  });
  return { spawn: spawn as unknown as typeof Spawn & typeof spawn, children, requests };
}

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const nodeSetTimeout = globalThis.setTimeout;
const setPlatform = (value: string) => Object.defineProperty(process, "platform", { value });
beforeEach(() => setPlatform("win32"));
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  globalThis.setTimeout = nodeSetTimeout;
});
const settle = () => new Promise((r) => setImmediate(r));
const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const temps: string[] = [];
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "emcp helper-"));
  temps.push(d);
  return d;
};
afterAll(() => {
  for (const d of [...temps, home.dir]) cleanFixture(d, { recursive: true, force: true });
});
type Lookups = Pick<NonNullable<Parameters<typeof createHelper>[0]>, "imageOf" | "recordOf">;
const admits = async (images: string[] | undefined, lookups: Lookups) => {
  const f = fake(() => ({}));
  const r = (await createHelper({ spawn: f.spawn, ...lookups }).capture(7, 2, images)) as { unavailable?: string };
  if (r.unavailable !== undefined) expect(r.unavailable).toMatch(/^refused: PID 7 /);
  expect(f.requests).toHaveLength(r.unavailable === undefined ? 1 : 0);
  return r.unavailable === undefined;
};
const onSerialize = (during: () => void) => {
  const real = JSON.stringify;
  vi.spyOn(JSON, "stringify").mockImplementationOnce((value) => (during(), real(value)));
};
const reply = (c: ReturnType<typeof fake>["children"][number], id: number, result: object) => void c.stdout.write(`${JSON.stringify({ id, ok: true, result })}\n`);

it.each(["timeout", "exit", "beforeWrite"])("classifies a create request after %s", async kind => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const f = fake(() => undefined);
  const pending = createHelper({ spawn: f.spawn }).createFile("file", Buffer.from("new"), () => {
    if (kind === "beforeWrite") throw Error("Parent changed");
  });
  await settle();
  if (kind === "beforeWrite") {
    expect(f.requests).toHaveLength(0);
    expect(await pending).toEqual({ refusal: "Parent changed" });
  } else {
    expect(f.requests.map(r => r.verb)).toEqual(["createFile"]);
    if (kind === "timeout") await vi.advanceTimersByTimeAsync(TIMEOUT_MS.createFile);
    else f.children[0].emit("close", 1);
    expect(await pending).toEqual({ unknown: expect.any(String) });
  }
});

const modal = { hwnd: 5, cls: "Qt683QWindowIcon", text: "Opening world", visible: true, owner: 4, ownerEnabled: false };
const main = { hwnd: 4, cls: "Qt683QWindowIcon", text: "World Editor", visible: true, owner: 0, ownerEnabled: null };

describe("probe.ts through the default helper", () => {
  it("starts nothing at import, then 20 dialog reads in a row and a title read cost one process start", async () => {
    expect(mocked.spawn).not.toHaveBeenCalled();
    const f = fake((r) => (r.verb === "sample" ? { t: 1, alive: false } : { wins: [main, modal] }));
    mocked.spawn.mockImplementation(f.spawn);
    for (let i = 0; i < 20; i++) expect(await probeDialogs([11])).toEqual([{ pid: 11, dialogs: [modal] }]);
    expect(await probeTitles(11)).toEqual({ wins: [{ cls: main.cls, text: main.text }, { cls: modal.cls, text: modal.text }] });
    expect(mocked.spawn).toHaveBeenCalledTimes(1);
    const [exe, args, opts] = mocked.spawn.mock.calls[0];
    expect(exe).toBe("powershell");
    expect(args).toEqual(psArgs(HELPER_LOADER));
    expect(f.children[0].frame.equals(frameOf(HELPER_SCRIPT))).toBe(true);
    expect(opts).toEqual({ windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    expect(f.requests[0]).toEqual({ id: expect.any(Number), verb: "windows", args: { pid: 11, names: true } });
    expect(f.requests.at(-1)!.args).toEqual({ pid: 11, names: false });
    f.children[0].emit("close", 0);
  });

  it("startProbe samples several PIDs on one helper, repeats alive: false for an ended PID until stopped", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let dead = false;
    const f = fake((r) => ({ t: 1, alive: !(dead && r.args.pid === 1), port: null }));
    mocked.spawn.mockClear().mockImplementation(f.spawn);
    const a: unknown[] = [];
    const b: unknown[] = [];
    const pa = startProbe(1, 5775, (s) => a.push(s));
    const pb = startProbe(2, 0, (s) => b.push(s));
    await vi.waitFor(() => expect([a.length, b.length]).toEqual([1, 1]));
    dead = true;
    vi.advanceTimersByTime(5000);
    await vi.waitFor(() => expect([a.length, b.length]).toEqual([2, 2]));
    expect(a[1]).toEqual({ t: 1, alive: false, port: null });
    vi.advanceTimersByTime(5000);
    await vi.waitFor(() => expect([a.length, b.length]).toEqual([3, 3]));
    expect(a[2]).toEqual({ t: 1, alive: false, port: null });
    pa.stop();
    pb.stop();
    vi.advanceTimersByTime(20_000);
    await settle();
    expect([a.length, b.length]).toEqual([3, 3]);
    expect(mocked.spawn).toHaveBeenCalledTimes(1);
    mocked.spawn.mock.results[0].value.emit("close", 0);
  });

  it("probeTitles drops entries without a text and reports a missing window list as unavailable", async () => {
    const replies: object[] = [{ wins: [{}] }, {}, { wins: "x" }];
    const f = fake(() => replies.shift());
    mocked.spawn.mockClear().mockImplementation(f.spawn);
    expect(await probeTitles(11)).toEqual({ wins: [] });
    const none = { unavailable: "the title read gave no window list" };
    expect(await probeTitles(11)).toEqual(none);
    expect(await probeTitles(11)).toEqual(none);
    f.children[0].emit("close", 0);
  });

  const unread = "refused: the window list could not be read (EnumWindows failed, error 5)";

  it("reports a window list that could not be read as unavailable, not as no dialog and no title", async () => {
    const f = fake(() => undefined);
    mocked.spawn.mockClear().mockImplementation(f.spawn);
    const answer = async <T>(pending: Promise<T>, n: number) => {
      await vi.waitFor(() => expect(f.requests).toHaveLength(n));
      f.children[0].stdout.write(`${JSON.stringify({ id: f.requests[n - 1].id, ok: false, error: unread })}\n`);
      return pending;
    };
    expect(await answer(probeDialogs([11]), 1)).toEqual([{ pid: 11, unavailable: unread }]);
    expect(await answer(probeTitles(11), 2)).toEqual({ unavailable: unread });
    f.children[0].emit("close", 0);
  });

  it("startProbe hands no sample on when the sample is unavailable", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const f = fake(() => undefined);
    mocked.spawn.mockClear().mockImplementation(f.spawn);
    const got: unknown[] = [];
    const probe = startProbe(1, 5775, (s) => got.push(s));
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    f.children[0].stdout.write(`${JSON.stringify({ id: f.requests[0].id, ok: false, error: unread })}\n`);
    await settle();
    await settle();
    expect(got).toEqual([]);
    vi.advanceTimersByTime(5000);
    await vi.waitFor(() => expect(f.requests).toHaveLength(2));
    reply(f.children[0], f.requests[1].id, { t: 2, alive: false });
    await vi.waitFor(() => expect(got).toEqual([{ t: 2, alive: false }]));
    probe.stop();
    f.children[0].emit("close", 0);
  });

  it("off Windows every verb is unavailable and nothing is started", async () => {
    setPlatform("linux");
    const f = fake(() => ({}));
    const h = createHelper({ spawn: f.spawn, isKnownPid: () => { throw new Error("not read"); } });
    const no = { unavailable: "only Windows can be checked" };
    expect(await Promise.all([h.windows(1), h.sample(1, 0), h.tree(1, 2), h.act(1, 2, [3], "invoke"), h.capture(1, 2), h.foreground()])).toEqual(Array(6).fill(no));
    expect(f.spawn).not.toHaveBeenCalled();
  });
});

describe("helper client", () => {
  it("sends one request at a time, in order", async () => {
    const f = fake(() => undefined);
    const h = createHelper({ spawn: f.spawn });
    const first = h.windows(1);
    const second = h.foreground();
    await settle();
    expect(f.requests.map((r) => r.verb)).toEqual(["windows"]);
    f.children[0].stdout.write(`${JSON.stringify({ id: f.requests[0].id, ok: true, result: { wins: [] } })}\n`);
    expect(await first).toEqual({ wins: [] });
    await settle();
    expect(f.requests.map((r) => r.verb)).toEqual(["windows", "foreground"]);
    f.children[0].stdout.write(`${JSON.stringify({ id: f.requests[1].id, ok: false, error: "refused: why" })}\n`);
    expect(await second).toEqual({ unavailable: "refused: why" });
  });

  it("ends the helper after 5 idle minutes with an unref'd timer, and the next request starts a new one", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const timers = vi.spyOn(globalThis, "setTimeout");
    const f = fake(() => ({ wins: [] }));
    const h = createHelper({ spawn: f.spawn });
    await h.windows(1);
    expect(IDLE_MS).toBe(300_000);
    const idle = timers.mock.results[timers.mock.calls.findIndex((c) => c[1] === IDLE_MS)].value as { hasRef?: () => boolean };
    if (idle.hasRef) expect(idle.hasRef()).toBe(false);
    expect(f.children[0].unref).toHaveBeenCalled();
    vi.advanceTimersByTime(IDLE_MS - 1);
    await h.windows(1);
    vi.advanceTimersByTime(IDLE_MS - 1);
    expect(f.children[0].kill).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(f.children[0].kill).toHaveBeenCalledTimes(1);
    await h.windows(1);
    expect(f.spawn).toHaveBeenCalledTimes(2);
  });

  it("fails a request past its deadline, kills the helper and runs the queued one on a new helper", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let hang = true;
    const f = fake(() => (hang ? ((hang = false), undefined) : { wins: [] }));
    const h = createHelper({ spawn: f.spawn });
    const hung = h.windows(1);
    const queued = h.sample(2, 0);
    await settle();
    vi.advanceTimersByTime(TIMEOUT_MS.windows);
    expect(await hung).toEqual({ unavailable: "the helper did not answer windows within 8 s" });
    expect(f.children[0].kill).toHaveBeenCalled();
    f.children[0].emit("close", 1);
    expect(await queued).toEqual({ wins: [] });
    expect(f.spawn).toHaveBeenCalledTimes(2);
    expect(Math.max(...Object.values(TIMEOUT_MS))).toBeLessThanOrEqual(15_000);
  });

  it("a helper that dies or cannot start fails that request only, with no restart loop", async () => {
    const f = fake(() => undefined);
    const h = createHelper({ spawn: f.spawn });
    const first = h.windows(1);
    await settle();
    f.children[0].emit("close", 1);
    expect(await first).toEqual({ unavailable: "the helper ended before it answered" });
    await settle();
    expect(f.spawn).toHaveBeenCalledTimes(1);
    const second = h.windows(1);
    f.children[1].emit("error", new Error("spawn powershell ENOENT"));
    expect(await second).toEqual({ unavailable: "the helper did not start (spawn powershell ENOENT)" });
    expect(f.spawn).toHaveBeenCalledTimes(2);
  });

  it("refuses tree, act and capture on a PID that is not known, before any spawn", async () => {
    const f = fake(() => ({}));
    const isKnownPid = vi.fn(() => false);
    const h = createHelper({ spawn: f.spawn, isKnownPid });
    for (const r of await Promise.all([h.tree(7, 2), h.act(7, 2, [1], "invoke"), h.capture(7, 2)]))
      expect(r).toEqual({ unavailable: expect.stringMatching(/^refused: PID 7 is not a running /) });
    expect(isKnownPid).toHaveBeenCalledTimes(3);
    expect(f.spawn).not.toHaveBeenCalled();
  });

  it("checks the PID again when a queued request is written, also after the helper was replaced", async () => {
    const f = fake(() => undefined);
    let known = true;
    const h = createHelper({ spawn: f.spawn, isKnownPid: () => known });
    const read = h.windows(1);
    const shot = h.capture(7, 2);
    await settle();
    known = false;
    f.children[0].emit("close", 1);
    expect(await read).toEqual({ unavailable: "the helper ended before it answered" });
    expect(await shot).toEqual({ unavailable: expect.stringMatching(/^refused: PID 7 /) });
    await settle();
    expect(f.requests.map((r) => r.verb)).toEqual(["windows"]);
    expect(f.spawn).toHaveBeenCalledTimes(1);
  });

  it("fails a tree read at 8,000 ms", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const f = fake(() => undefined);
    const h = createHelper({ spawn: f.spawn, isKnownPid: () => true });
    let got: unknown;
    void h.tree(7, 2).then((r) => (got = r));
    await vi.advanceTimersByTimeAsync(7999);
    expect(got).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(got).toEqual({ unavailable: "the helper did not answer tree within 8 s" });
    expect(f.children[0].kill).toHaveBeenCalled();
  });

  it("counts the deadline from the caller's request: a queued request fails on time and is never written", async () => {
    vi.useFakeTimers();
    const f = fake(() => undefined);
    const h = createHelper({ spawn: f.spawn, isKnownPid: () => true });
    void h.sample(1, 0);
    let got: unknown;
    void h.tree(7, 2).then((r) => (got = r));
    await vi.advanceTimersByTimeAsync(7999);
    expect(got).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(got).toEqual({ unavailable: "tree was still waiting for the helper after 8 s" });
    expect(f.children[0].kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(f.requests.map((r) => r.verb)).toEqual(["sample"]);
  });

  it("counts a slow PID lookup against the deadline and gives the helper only the time left", async () => {
    vi.useFakeTimers();
    const f = fake((r) => (r.verb === "foreground" ? {} : undefined));
    const isKnownPid = vi.fn((_pid: number, _ms: number) => new Promise<boolean>((r) => setTimeout(() => r(true), 1000)));
    const h = createHelper({ spawn: f.spawn, isKnownPid });
    await h.foreground();
    let got: unknown;
    void h.tree(7, 2).then((r) => (got = r));
    await vi.advanceTimersByTimeAsync(1000);
    expect(isKnownPid).toHaveBeenCalledWith(7, 8000, KNOWN_IMAGES);
    await vi.waitFor(() => expect(f.requests).toHaveLength(2));
    expect(f.requests[1].args.budgetMs).toBeLessThanOrEqual(5500);
    expect(f.requests[1].args.budgetMs).toBeGreaterThan(5000);
    await vi.advanceTimersByTimeAsync(7000);
    expect(got).toEqual({ unavailable: "the helper did not answer tree within 8 s" });
    expect(f.children[0].kill).toHaveBeenCalled();
  });

  it("writes nothing when the PID lookup ends after the deadline, and refuses when it fails", async () => {
    vi.useFakeTimers();
    const f = fake(() => undefined);
    let late!: (known: boolean) => void;
    const h = createHelper({ spawn: f.spawn, isKnownPid: () => new Promise<boolean>((r) => (late = r)) });
    const slow = h.capture(7, 2);
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS.capture);
    expect(await slow).toEqual({ unavailable: "refused: PID 7 could not be checked within 15 s" });
    late(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.spawn).not.toHaveBeenCalled();
    const broken = createHelper({ spawn: f.spawn, isKnownPid: () => Promise.reject(new Error("no list")) });
    expect(await broken.capture(7, 2)).toEqual({ unavailable: expect.stringMatching(/^refused: PID 7 /) });
    expect(f.spawn).not.toHaveBeenCalled();
  });

  it.skipIf(platform.value !== "win32")("refuses a running process that is not a game or Workbench exe, by the real lookup", async () => {
    const f = fake(() => ({}));
    expect(await createHelper({ spawn: f.spawn }).capture(process.pid, 2)).toEqual({ unavailable: expect.stringMatching(/^refused: PID \d+ is not a running /) });
    expect(f.spawn).not.toHaveBeenCalled();
  });

  it("writes nothing when the deadline passes while the helper starts", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const f = fake(() => undefined);
    const slow = vi.fn((exe: string, args: string[], o: object) => {
      vi.setSystemTime(Date.now() + TIMEOUT_MS.tree);
      return f.spawn(exe, args, o);
    });
    const h = createHelper({ spawn: slow as unknown as typeof f.spawn, isKnownPid: () => true });
    expect(await h.tree(7, 2)).toEqual({ unavailable: "tree was not sent: its time ran out before it could be written" });
    await settle();
    expect(slow).toHaveBeenCalledTimes(1);
    expect(f.requests).toEqual([]);
    expect(f.children[0].stdin.readableLength).toBe(0);
  });

  it("writes nothing when the deadline passes while the request is serialized, and serves the next one", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const f = fake(() => ({ hwnd: 1 }));
    const h = createHelper({ spawn: f.spawn, isKnownPid: () => true });
    let next: Promise<unknown> | undefined;
    onSerialize(() => (vi.setSystemTime(Date.now() + TIMEOUT_MS.act), (next = h.foreground())));
    const slow = h.act(7, 2, [1], "set_value", "x");
    expect(await slow).toEqual({ unavailable: "act was not sent: its time ran out before it could be written" });
    expect(await next).toEqual({ hwnd: 1 });
    expect(f.requests.map((r) => r.verb)).toEqual(["foreground"]);
  });

  it("fails 10,000 expired queued requests after a late reply without recursing, and writes none of them", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let answer = false;
    const f = fake(() => (answer ? { wins: [] } : undefined));
    const h = createHelper({ spawn: f.spawn });
    const all = Array.from({ length: 10_001 }, () => h.windows(1));
    await settle();
    vi.setSystemTime(Date.now() + TIMEOUT_MS.windows);
    f.children[0].stdout.write(`${JSON.stringify({ id: f.requests[0].id, ok: true, result: { wins: [] } })}\n`);
    const got = await Promise.all(all);
    expect(got[0]).toEqual({ unavailable: "the helper did not answer windows within 8 s" });
    expect(new Set(got.slice(1).map((r) => JSON.stringify(r)))).toEqual(new Set([JSON.stringify({ unavailable: "windows was still waiting for the helper after 8 s" })]));
    expect(f.requests).toHaveLength(1);
    answer = true;
    expect(await h.windows(1)).toEqual({ wins: [] });
    expect(f.requests).toHaveLength(2);
  });

  it("does not accept a reply that arrives after the deadline but before the timer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const f = fake(() => undefined);
    const h = createHelper({ spawn: f.spawn });
    const read = h.windows(1);
    await settle();
    vi.setSystemTime(Date.now() + TIMEOUT_MS.windows);
    f.children[0].stdout.write(`${JSON.stringify({ id: f.requests[0].id, ok: true, result: { wins: [] } })}\n`);
    expect(await read).toEqual({ unavailable: "the helper did not answer windows within 8 s" });
    expect(f.children[0].kill).toHaveBeenCalled();
  });

  it("does not look up a PID for a queued request whose deadline has passed, and writes the next one at once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const f = fake(() => undefined);
    const isKnownPid = vi.fn(() => true);
    const h = createHelper({ spawn: f.spawn, isKnownPid });
    const first = h.sample(1, 0);
    const late = h.tree(7, 2);
    await settle();
    vi.setSystemTime(Date.now() + TIMEOUT_MS.tree);
    f.children[0].stdout.write(`${JSON.stringify({ id: f.requests[0].id, ok: true, result: { alive: false } })}\n`);
    expect(await first).toEqual({ alive: false });
    expect(await late).toEqual({ unavailable: "refused: PID 7 could not be checked within 8 s" });
    expect(isKnownPid).not.toHaveBeenCalled();
    void h.foreground();
    await settle();
    expect(f.requests.map((r) => r.verb)).toEqual(["sample", "foreground"]);
  });

  it.each([
    ["has emitted exit", (c: ReturnType<typeof fake>["children"][number]) => void c.emit("exit", 1, null)],
    ["has an ended stdin", (c: ReturnType<typeof fake>["children"][number]) => void c.stdin.end()],
  ])("starts a new helper for a request when the old one %s but has not closed", async (_name, die) => {
    let answer = true;
    const f = fake(() => (answer ? { wins: [] } : undefined));
    const h = createHelper({ spawn: f.spawn });
    await h.windows(1);
    die(f.children[0]);
    answer = false;
    const next = h.windows(2);
    await settle();
    expect(f.spawn).toHaveBeenCalledTimes(2);
    f.children[0].emit("close", 1);
    f.children[1].stdout.write(`${JSON.stringify({ id: f.requests.at(-1)!.id, ok: true, result: { wins: [] } })}\n`);
    expect(await next).toEqual({ wins: [] });
    expect(f.requests.map((r) => r.args.pid)).toEqual([1, 2]);
  });

  it("never writes an already written request to a second helper", async () => {
    let answer = false;
    const f = fake(() => (answer ? { wins: [] } : undefined));
    const h = createHelper({ spawn: f.spawn });
    const written = h.windows(1);
    const queued = h.windows(2);
    await settle();
    f.children[0].emit("exit", 1, null);
    answer = true;
    f.children[0].emit("close", 1);
    expect(await written).toEqual({ unavailable: "the helper ended before it answered" });
    expect(await queued).toEqual({ wins: [] });
    expect(f.requests.map((r) => r.args.pid)).toEqual([1, 2]);
    expect(f.spawn).toHaveBeenCalledTimes(2);
  });

  it("ends a helper that reports an error without closing, and runs the next request on a new one", async () => {
    const f = fake(() => undefined);
    const h = createHelper({ spawn: f.spawn });
    const written = h.windows(1);
    const next = h.windows(2);
    await settle();
    f.children[0].emit("error", new Error("boom"));
    expect(await written).toEqual({ unavailable: "the helper did not start: boom" });
    expect(f.children[0].kill).toHaveBeenCalledTimes(1);
    await settle();
    expect(f.spawn).toHaveBeenCalledTimes(2);
    expect(f.requests.map((r) => r.args.pid)).toEqual([1, 2]);
    reply(f.children[1], f.requests[1].id, { wins: [] });
    expect(await next).toEqual({ wins: [] });
  });

  it("knows the images it is given, the stock ones by default, in any ASCII case, and nothing else", async () => {
    const check = (image: string | undefined, images?: string[]) => admits(images, { imageOf: async () => image });
    for (const image of ["ArmaReforgerWorkbenchSteamDiag.exe", "ArmaReforgerServer.exe", "armareforgersteam.exe"]) expect(await check(image), image).toBe(true);
    for (const image of ["ExampleWorkbench.exe", "notepad.exe", "", undefined]) expect(await check(image), String(image)).toBe(false);
    for (const image of ["ExampleWorkbench.exe", "exampleworkbench.EXE"]) expect(await check(image, ["ExampleWorkbench.exe"]), image).toBe(true);
    for (const image of ["LaneW9Workbench.exe", "ArmaReforgerServer.exe", "ExampleWor\u212Abench.exe"]) expect(await check(image, ["ExampleWorkbench.exe"]), image).toBe(false);
    expect(await check("ExampleWorkbench.exe", [])).toBe(false);
  });

  it("checks each guarded request against its own caller's images, on one helper", async () => {
    const f = fake(() => ({}));
    const h = createHelper({ spawn: f.spawn, imageOf: async () => "LaneAWorkbench.exe" });
    const refused = { unavailable: expect.stringMatching(/^refused: PID 7 /) };
    const a = ["LaneAWorkbench.exe"];
    const b = ["LaneBWorkbench.exe"];
    expect(await Promise.all([h.capture(7, 2, a), h.capture(7, 2, b), h.capture(7, 2), h.tree(7, 2), h.act(7, 2, [1], "invoke")])).toEqual([{}, refused, refused, refused, refused]);
    expect(await Promise.all([h.tree(7, 2, 12, 500, a), h.act(7, 2, [1], "invoke", undefined, a), h.capture(7, 2, b)])).toEqual([{}, {}, refused]);
  });

  describe("CrashReporter guard", () => {
    type Row = { pid?: number; name?: string | null; ppid?: number | null; created?: string | null };
    const check = (own: Row | undefined, parent: Row | undefined, images?: string[], image = own?.name ?? undefined) =>
      admits(images, {
        imageOf: async () => image,
        recordOf: async (pid) => {
          const r = pid === 7 ? own : pid === 3 ? parent : undefined;
          return r && ({ pid, ...r } as ProcessRecord);
        },
      });
    const wb = { name: "ArmaReforgerWorkbenchSteamDiag.exe", ppid: 1, created: "639316040841230000" };
    const cr = { name: "CrashReporter.exe", ppid: 3, created: "639316040841240000" };

    it("pins the reporter to the milliseconds of its checked record", async () => {
      const f = fake(() => ({}));
      const h = createHelper({ spawn: f.spawn, imageOf: async () => cr.name, recordOf: async (pid) => ({ pid, ...(pid === 7 ? cr : wb) }) });
      const ms = 1796007284124;
      expect(await h.capture(7, 2, undefined, ms + 1)).toEqual({ unavailable: "refused: the CrashReporter creation time changed" });
      expect(await h.capture(7, 2)).toEqual({});
      expect(f.requests.map((r) => r.args)).toEqual([{ pid: 7, hwnd: 2, created: ms, images: ["CrashReporter.exe"] }]);
    });

    it("admits a caller's lane exe, and the stock images when the caller names none", async () => {
      expect(await check({ name: "ExampleWorkbench.exe" }, undefined, ["ExampleWorkbench.exe"])).toBe(true);
      expect(await check({ name: wb.name }, undefined)).toBe(true);
    });

    it("admits a CrashReporter of an admitted parent, also when both were created at the same time", async () => {
      expect(await check(cr, wb)).toBe(true);
      expect(await check({ ...cr, created: "639316040841230000" }, wb)).toBe(true);
      expect(await check(cr, { ...wb, name: "ExampleWorkbench.exe" }, ["ExampleWorkbench.exe"])).toBe(true);
    });

    it("refuses a CrashReporter whose parent image is not admitted", async () => {
      expect(await check(cr, { ...wb, name: "notepad.exe" })).toBe(false);
      expect(await check(cr, { ...wb, name: "ExampleWorkbench.exe" })).toBe(false);
      expect(await check(cr, wb, ["ExampleWorkbench.exe"])).toBe(false);
      expect(await check(cr, { ...cr, ppid: 1, created: "639316040841230000" })).toBe(false);
    });

    it("refuses a CrashReporter whose parent was created after it, by one millisecond", async () => {
      expect(await check(cr, { ...wb, created: "639316040841240001" })).toBe(false);
    });

    const early = "639316040841231000";
    const late = "639316040841239000";

    it("refuses a parent created later in the same millisecond, also by one tick", async () => {
      expect(await check({ ...cr, created: early }, { ...wb, created: late })).toBe(false);
      expect(await check({ ...cr, created: early }, { ...wb, created: "639316040841231001" })).toBe(false);
    });

    it("admits a parent with the same full-precision creation time, or an earlier one", async () => {
      expect(await check({ ...cr, created: early }, { ...wb, created: early })).toBe(true);
      expect(await check({ ...cr, created: late }, { ...wb, created: early })).toBe(true);
    });

    it("refuses a CrashReporter whose parent has exited", async () => {
      expect(await check(cr, undefined)).toBe(false);
      expect(await check(cr, { name: wb.name })).toBe(false);
    });

    it.each<[string, Row | undefined, Row | undefined]>([
      ["own record has only a name", { name: cr.name }, wb],
      ["no parent PID (null)", { ...cr, ppid: null }, wb],
      ["parent PID 0", { ...cr, ppid: 0 }, wb],
      ["no own creation time", { ...cr, created: null }, wb],
      ["no parent image", cr, { ppid: 1, created: "639316040841230000" }],
      ["no parent image (null)", cr, { ...wb, name: null }],
      ["no parent creation time", cr, { ...wb, created: null }],
      ["a parent creation time that is not digits", cr, { ...wb, created: "10x" }],
      ["the parent row has a null parent PID", cr, { ...wb, ppid: null }],
      ["the parent row has parent PID 0", cr, { ...wb, ppid: 0 }],
      ["the parent row has no parent PID", cr, { name: wb.name, created: "639316040841230000" }],
      ["the parent row is of another PID", cr, { ...wb, pid: 4 }],
      ["the own row is of another PID", { ...cr, pid: 4 }, wb],
    ])("refuses a CrashReporter when %s", async (_why, own, parent) => {
      expect(await check(own, parent)).toBe(false);
    });

    it("refuses a CrashReporter when its record cannot be read", async () => {
      expect(await check(undefined, wb, undefined, cr.name)).toBe(false);
    });

    it("never admits a reporter by name, or as a parent, when the caller's images list it", async () => {
      const images = ["crashreporter.EXE", wb.name];
      expect(await check(cr, undefined, images)).toBe(false);
      expect(await check({ name: cr.name }, undefined, images)).toBe(false);
      expect(await check(cr, { ...cr, ppid: 1, created: "639316040841230000" }, images)).toBe(false);
      expect(await check(cr, wb, images)).toBe(true);
    });

    it("refuses a PID that is another process by the time its record is read", async () => {
      expect(await check({ ...cr, name: "notepad.exe" }, wb, undefined, cr.name)).toBe(false);
    });

    it("refuses a CrashReporter when a lookup rejects, through the helper, with the usual text", async () => {
      const f = fake(() => ({}));
      const h = createHelper({ spawn: f.spawn, imageOf: async () => cr.name, recordOf: () => Promise.reject(new Error("timed out")) });
      expect(await h.capture(7, 2)).toEqual({ unavailable: "refused: PID 7 is not a running Workbench, game client or dedicated server (or the process list could not be read)" });
      expect(f.spawn).not.toHaveBeenCalled();
    });

    it.each(["CrashReporter\u00AD.exe", "Crash\u212Aeporter.exe", "CrashReporter.exe.exe", "xCrashReporter.exe"])("refuses the lookalike %j", async (name) => {
      expect(await check({ ...cr, name }, wb)).toBe(false);
    });

    it("admits a case variant of CrashReporter.exe", async () => {
      expect(await check({ ...cr, name: "crashreporter.EXE" }, wb)).toBe(true);
    });

    it("never matches an image name or allowlist entry with ? or a non-ASCII character", async () => {
      const odd = ["Lane?.exe", "Lan\u00E9.exe", "ExampleWor\u212Abench.exe"];
      for (const name of odd) expect(await check({ name }, undefined, [name]), name).toBe(false);
      expect(await check({ name: "ExampleWorkbench.exe" }, undefined, ["ExampleWor\u212Abench.exe"])).toBe(false);
      expect(await check({ name: "Lane.exe" }, undefined, ["Lan\u00E9.exe", "Lane.exe"])).toBe(true);
      for (const name of ["Crash?eporter.exe", "Crash\u00E9eporter.exe"]) expect(await check({ ...cr, name }, wb, [name, wb.name]), name).toBe(false);
      for (const name of odd) expect(await check(cr, { ...wb, name }, [name]), name).toBe(false);
    });

    it.each([7, 3])("refuses when the record of PID %i arrives after the deadline, and writes nothing", async (slowPid) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const f = fake(() => ({}));
      const h = createHelper({
        spawn: f.spawn,
        imageOf: async () => cr.name,
        recordOf: async (p) => {
          if (p === slowPid) vi.setSystemTime(Date.now() + TIMEOUT_MS.tree);
          return { pid: p, ...(p === 7 ? cr : wb) };
        },
      });
      expect(await h.tree(7, 2)).toEqual({ unavailable: "refused: PID 7 could not be checked within 8 s" });
      expect(f.spawn).not.toHaveBeenCalled();
    });

    it.each([
      ["1 ms before", -1, true],
      ["at", 0, false],
      ["1 ms after", 1, false],
    ])("reads the parent record that arrives %s the deadline only if it is in time", async (_when, offset, used) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const f = fake(() => ({}));
      const reads = { pid: 0, name: 0, ppid: 0, created: 0 };
      const values = { pid: 3, ...wb };
      const parent = {} as ProcessRecord;
      for (const key of Object.keys(reads) as (keyof typeof reads)[]) Object.defineProperty(parent, key, { get: () => (reads[key]++, values[key]) });
      let end = 0;
      const h = createHelper({
        spawn: f.spawn,
        imageOf: async () => cr.name,
        recordOf: async (p) => (p === 7 ? { pid: 7, ...cr } : (vi.setSystemTime(end + offset), parent)),
      });
      if (used) await h.foreground();
      end = Date.now() + TIMEOUT_MS.tree;
      const got = await h.tree(7, 2);
      if (used) {
        expect(got).toEqual({});
        expect(f.requests).toHaveLength(2);
        expect(reads.pid).toBeGreaterThan(0);
      } else {
        expect(reads).toEqual({ pid: 0, name: 0, ppid: 0, created: 0 });
        expect(got).toEqual({ unavailable: "refused: PID 7 could not be checked within 8 s" });
        expect(f.requests).toHaveLength(0);
        expect(f.spawn).not.toHaveBeenCalled();
      }
    });

    it("does not export the PID check", async () => {
      expect(await import("../../src/watchdog/win-helper.js")).not.toHaveProperty("isKnownPid");
    });

    it("refuses an unrelated process, also under an admitted parent", async () => {
      expect(await check({ ...cr, name: "notepad.exe" }, wb)).toBe(false);
    });

    it("gives each lookup only the time left and starts none once it is used up", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const run = async (ms: number) => {
        const budgets: number[] = [];
        const spend = (left: number) => {
          budgets.push(left);
          vi.setSystemTime(Date.now() + ms);
        };
        const h = createHelper({
          spawn: fake(() => ({})).spawn,
          imageOf: async (_pid, left) => (spend(left), cr.name),
          recordOf: async (pid, left) => (spend(left), { pid, ...(pid === 7 ? cr : wb) }),
        });
        await h.foreground();
        return [!("unavailable" in (await h.tree(7, 2))), budgets];
      };
      expect(await run(2400)).toEqual([true, [8000, 5600, 3200]]);
      expect(await run(4000)).toEqual([false, [8000, 4000]]);
      expect(await run(9600)).toEqual([false, [8000]]);
    });

    it.each([
      ["each lookup is slow", 3000, 3],
      ["one lookup outlasts the deadline", 9000, 1],
    ])("refuses at the deadline and writes nothing when %s", async (_why, ms, started) => {
      vi.useFakeTimers();
      const f = fake(() => ({}));
      let lookups = 0;
      const slow = <T>(v: T) => (lookups++, new Promise<T>((r) => setTimeout(() => r(v), ms)));
      const h = createHelper({ spawn: f.spawn, imageOf: () => slow(cr.name), recordOf: (p) => slow({ pid: p, ...(p === 7 ? cr : wb) }) });
      let got: unknown;
      void h.tree(7, 2).then((r) => (got = r));
      await vi.advanceTimersByTimeAsync(TIMEOUT_MS.tree);
      expect(got).toEqual({ unavailable: "refused: PID 7 could not be checked within 8 s" });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(lookups).toBe(started);
      expect(f.spawn).not.toHaveBeenCalled();
    });

    const nearEnd = async (ms: number) => {
      vi.useFakeTimers();
      const f = fake(() => ({}));
      const records: [number, number][] = [];
      const h = createHelper({
        spawn: f.spawn,
        imageOf: async () => cr.name,
        recordOf: (p, left) => (records.push([p, left]), new Promise((r) => setTimeout(() => r({ pid: p, ...(p === 7 ? cr : wb) }), p === 7 ? ms : 0))),
      });
      let got: unknown;
      void h.tree(7, 2).then((r) => (got = r));
      await vi.advanceTimersByTimeAsync(ms);
      return { f, records, got: () => got };
    };

    it.each([TIMEOUT_MS.tree - 1, TIMEOUT_MS.tree])("starts no parent lookup when the reporter's record ends at %i ms of the request", async (ms) => {
      const { f, records, got } = await nearEnd(ms);
      expect(got()).toEqual({ unavailable: "refused: PID 7 could not be checked within 8 s" });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(records).toEqual([[7, TIMEOUT_MS.tree]]);
      expect(f.spawn).not.toHaveBeenCalled();
    });

    it("still starts the parent lookup, with the 2 ms left, when the record ends 2 ms before the deadline", async () => {
      const { records } = await nearEnd(TIMEOUT_MS.tree - 2);
      await vi.advanceTimersByTimeAsync(0);
      expect(records).toEqual([[7, TIMEOUT_MS.tree], [3, 2]]);
    });

    it("measures every lookup against the request's deadline, with a clock that moves between any two reads", async () => {
      let now = 0;
      const ends: number[] = [];
      const seen = (left: number) => ends.push(now + left);
      const f = fake(() => ({}));
      const h = createHelper({
        spawn: f.spawn,
        imageOf: async (_p, left) => (seen(left), cr.name),
        recordOf: async (p, left) => (seen(left), { pid: p, ...(p === 7 ? cr : wb) }),
      });
      await h.foreground();
      vi.spyOn(Date, "now").mockImplementation(() => (now += 100));
      expect(await h.tree(7, 2)).toEqual({});
      expect(ends).toEqual(Array(3).fill(100 + TIMEOUT_MS.tree));
    });

    it("starts no lookup at all for a request with 1 ms left", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const f = fake(() => undefined);
      const imageOf = vi.fn(async () => cr.name);
      const h = createHelper({ spawn: f.spawn, imageOf });
      const first = h.sample(1, 0);
      const late = h.tree(7, 2);
      await settle();
      vi.setSystemTime(Date.now() + TIMEOUT_MS.tree - 1);
      f.children[0].stdout.write(`${JSON.stringify({ id: f.requests[0].id, ok: true, result: { alive: false } })}\n`);
      await first;
      expect(await late).toEqual({ unavailable: "refused: PID 7 could not be checked within 8 s" });
      expect(imageOf).not.toHaveBeenCalled();
    });

    it("says the PID could not be checked when a lookup gives up at the deadline before the timer fires", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const f = fake(() => ({}));
      const h = createHelper({ spawn: f.spawn, isKnownPid: async () => (vi.setSystemTime(Date.now() + TIMEOUT_MS.tree), false) });
      expect(await h.tree(7, 2)).toEqual({ unavailable: "refused: PID 7 could not be checked within 8 s" });
      expect(f.spawn).not.toHaveBeenCalled();
    });
  });

  describe("crashReporters", () => {
    it("passes 0, 1 and 2 reporters through, without a PID check", async () => {
      const lists = [[], [{ pid: 8, ppid: 7, created: 1 }], [{ pid: 8, ppid: 7, created: 1 }, { pid: 9, ppid: 7, created: 2 }]];
      const left = [...lists];
      const f = fake(() => ({ crs: left.shift() }));
      const h = createHelper({ spawn: f.spawn, isKnownPid: () => { throw new Error("not read"); } });
      for (const crs of lists) expect(await h.crashReporters(7)).toEqual({ crs });
      expect(f.requests[0]).toEqual({ id: expect.any(Number), verb: "crashReporters", args: { pid: 7 } });
    });

    it("is unavailable after 8 s", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const f = fake(() => undefined);
      const h = createHelper({ spawn: f.spawn });
      let got: unknown;
      void h.crashReporters(7).then((r) => (got = r));
      await vi.advanceTimersByTimeAsync(7999);
      expect(got).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(TIMEOUT_MS.crashReporters).toBe(8000);
      expect(got).toEqual({ unavailable: "the helper did not answer crashReporters within 8 s" });
      expect(f.children[0].kill).toHaveBeenCalled();
    });
  });

  describe("a request ended while it is written, and a helper that cannot be killed", () => {
    it("leaves the next request's helper alone when serialization ends the first, submits that request and throws", async () => {
      const f = fake(() => undefined);
      const h = createHelper({ spawn: f.spawn, isKnownPid: () => true });
      let next!: ReturnType<typeof h.windows>;
      onSerialize(() => {
        f.children[0].emit("error", new Error("gone"));
        next = h.windows(2);
        throw new Error("boom");
      });
      const act = h.act(7, 2, [1], "set_value", "x");
      expect(await act).toEqual({ unavailable: "the helper did not start: gone" });
      await settle();
      expect(f.spawn).toHaveBeenCalledTimes(2);
      expect(f.children[1].kill).not.toHaveBeenCalled();
      expect(f.requests.map((r) => r.verb)).toEqual(["windows"]);
      reply(f.children[1], f.requests[0].id, { wins: [] });
      expect(await next).toEqual({ wins: [] });
    });

    it.each(["message", "toString"])("never reads a thrown value's %s, which could submit the next request", async (how) => {
      const f = fake(() => undefined);
      const h = createHelper({ spawn: f.spawn, isKnownPid: () => true });
      let next: ReturnType<typeof h.windows> | undefined;
      const read = vi.fn(() => {
        next ??= h.windows(2);
        return "boom";
      });
      const thrown = how === "message" ? Object.defineProperty(new Error(), "message", { get: read }) : { toString: read };
      onSerialize(() => {
        throw thrown;
      });
      const act = h.act(7, 2, [1], "set_value", "x");
      const first = await act;
      next ??= h.windows(2);
      let got: unknown;
      void next.then((r) => (got = r));
      await settle();
      expect(got).toBeUndefined();
      reply(f.children.at(-1)!, f.requests.at(-1)!.id, { wins: [] });
      await settle();
      expect(got).toEqual({ wins: [] });
      expect(first).toEqual({ unavailable: "act could not be written" });
      expect(read).not.toHaveBeenCalled();
    });

    it("ends the stdin of a helper that cannot be killed, and never writes to it again", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const f = fake(() => undefined);
      const h = createHelper({ spawn: f.spawn });
      const written = h.windows(1);
      const next = h.sample(2, 0);
      await settle();
      const old = f.children[0];
      old.kill.mockImplementation(() => {
        old.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM" }));
        return false;
      });
      const write = vi.spyOn(old.stdin, "write");
      vi.advanceTimersByTime(TIMEOUT_MS.windows);
      expect(old.kill).toHaveBeenCalledTimes(1);
      expect(old.stdin.writableEnded).toBe(true);
      expect(await written).toEqual({ unavailable: "the helper did not answer windows within 8 s" });
      await settle();
      expect(f.spawn).toHaveBeenCalledTimes(2);
      expect(f.requests.map((r) => r.args.pid)).toEqual([1, 2]);
      reply(f.children[1], f.requests[1].id, { alive: false });
      expect(await next).toEqual({ alive: false });
      expect(write).not.toHaveBeenCalled();
    });
  });
  it("kills a helper whose reply line is too long, ended or not, and uses a new one after", async () => {
    const f = fake(() => undefined);
    const h = createHelper({ spawn: f.spawn });
    const over = { unavailable: `the helper sent a reply over ${MAX_REPLY_BYTES} bytes` };
    for (const [i, tail] of ["", "\n"].entries()) {
      const read = h.windows(1);
      await settle();
      f.children[i].stdout.write(Buffer.alloc(MAX_REPLY_BYTES, "a"));
      f.children[i].stdout.write(`a${tail}`);
      expect(await read).toEqual(over);
      expect(f.children[i].kill).toHaveBeenCalled();
    }
    const read = h.foreground();
    await settle();
    const bytes = Buffer.from(`${JSON.stringify({ id: f.requests.at(-1)!.id, ok: true, result: { title: "\u00e4" } })}\r\n`);
    const cut = bytes.indexOf(0xc3) + 1;
    f.children[2].stdout.write(bytes.subarray(0, cut));
    await settle();
    f.children[2].stdout.write(bytes.subarray(cut));
    expect(await read).toEqual({ title: "\u00e4" });
    expect(f.spawn).toHaveBeenCalledTimes(3);
    expect(MAX_REPLY_BYTES).toBeGreaterThan((16_000_000 * 4 * 4) / 3);
  });

  it("passes the tree caps and truncated flag, the capture and the act arguments through", async () => {
    const tree = { root: { children: [] }, nodes: 500, truncated: true };
    const png = { width: 2, height: 3, png: "aGk=" };
    const f = fake((r) => (r.verb === "tree" ? tree : r.verb === "capture" ? png : { done: "set_value" }));
    const h = createHelper({ spawn: f.spawn, isKnownPid: () => true });
    expect(await h.tree(7, 2)).toEqual(tree);
    expect(await h.capture(7, 2)).toEqual(png);
    expect(await h.act(7, 2, [42, 1], "set_value", "x")).toEqual({ done: "set_value" });
    expect(f.requests.map((r) => r.args)).toEqual([
      { images: KNOWN_IMAGES, pid: 7, hwnd: 2, maxDepth: 12, maxNodes: 500, budgetMs: expect.any(Number) },
      { images: KNOWN_IMAGES, pid: 7, hwnd: 2 },
      { images: KNOWN_IMAGES, pid: 7, hwnd: 2, runtimeId: [42, 1], action: "set_value", value: "x" },
    ]);
  });
});

const privateDesktop = `Emcp-${"a".repeat(32)}`;

describe("booked window routing", () => {
  const markers = {
    ARMA_BOOKED_DESKTOP: "ArmaBookedHidden",
    ARMA_BOOKED_LANE: "W2",
    ENFUSION_WORKBENCH_LANE: "W2",
    ENFUSION_WORKBENCH_GRANT: "12:fixture",
  };
  const record = { kind: "workbench", pid: 7, lane: "W2", created: 1000, desktop: privateDesktop };
  const file = pidInstanceFile(WORKBENCH_INSTANCES, record.pid);
  const fixture = (changes: Partial<Record<keyof typeof markers, string | undefined>> = {}, instance: object | null = record) => {
    for (const [key, value] of Object.entries({ ...markers, ...changes })) vi.stubEnv(key, value);
    realFs.mkdirSync(WORKBENCH_INSTANCES, { recursive: true });
    if (instance) realFs.writeFileSync(file, JSON.stringify(instance));
    else realFs.rmSync(file, { force: true });
    const read = vi.mocked(readFileSync).mockClear();
    const f = fake(() => ({ wins: [] }));
    return { ...f, h: createHelper({ spawn: f.spawn }), read };
  };

  it("keeps opted-in window payloads without booked markers, including with a standalone grant", async () => {
    for (const grant of [undefined, markers.ENFUSION_WORKBENCH_GRANT]) {
      const f = fixture({ ARMA_BOOKED_DESKTOP: undefined, ARMA_BOOKED_LANE: undefined, ENFUSION_WORKBENCH_GRANT: grant });
      await f.h.windows(7, true, undefined, false, "booked-read");
      await f.h.windows(7, false, 1000, true, "booked-read");
      expect(f.requests.map((r) => r.args)).toEqual([{ pid: 7, names: true }, { pid: 7, names: false, created: 1000, bound: true }]);
      expect(f.read).not.toHaveBeenCalled();
    }
  });

  it.each([{}, { ARMA_BOOKED_LANE: undefined }])("keeps default windows and explicit titles with booked markers %j", async (change) => {
    const f = fixture(change);
    await f.h.windows(7, true);
    await f.h.windows(7, false, 1001, true);
    await f.h.mainTitles(7, 1000, "Default");
    const other = `Emcp-${"b".repeat(32)}`;
    await f.h.mainTitles(7, 1001, other);
    expect(f.requests.map((r) => r.args)).toEqual([
      { pid: 7, names: true }, { pid: 7, names: false, created: 1001, bound: true },
      { pid: 7, created: 1000, desktop: "Default" }, { pid: 7, created: 1001, desktop: other },
    ]);
    expect(f.read).not.toHaveBeenCalled();
  });

  it.each([
    ["full", 1000, true, false, { names: true }],
    ["bound", 1000, false, true, { names: false, bound: true }],
    ["discovery without creation", undefined, false, false, { names: false }],
  ] as const)("writes the selected instance for %s", async (_name, created, names, bound, extra) => {
    const f = fixture();
    await f.h.windows(7, names, created, bound, "booked-read");
    expect(f.read).toHaveBeenCalledExactlyOnceWith(file, "utf-8");
    expect(f.requests).toEqual([{ id: 1, verb: "windows", args: { pid: 7, created: 1000, privateDesktop, ...extra } }]);
  });

  it("keeps a queued request behind the booked read, and writes no booked request after its deadline", async () => {
    const f = fixture();
    const first = f.h.windows(7, false, undefined, false, "booked-read");
    const second = f.h.identity(7, 1000);
    await Promise.all([first, second]);
    expect(f.requests.map((r) => r.verb)).toEqual(["windows", "identity"]);

    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    f.read.mockImplementationOnce(() => {
      now += TIMEOUT_MS.windows;
      return JSON.stringify(record);
    });
    expect(await f.h.windows(7, false, undefined, false, "booked-read")).toMatchObject({ unavailable: expect.stringContaining("waiting") });
    expect(f.requests).toHaveLength(2);
  });

  it.each([
    ["no desktop", { ARMA_BOOKED_DESKTOP: undefined }],
    ["no lane", { ARMA_BOOKED_LANE: undefined }],
    ["no grant", { ENFUSION_WORKBENCH_GRANT: undefined }],
    ["blank grant", { ENFUSION_WORKBENCH_GRANT: " " }],
    ["wrong desktop", { ARMA_BOOKED_DESKTOP: "Default" }],
    ["invalid lane", { ARMA_BOOKED_LANE: "W0", ENFUSION_WORKBENCH_LANE: "W0" }],
    ["other lane", { ENFUSION_WORKBENCH_LANE: "W3" }],
  ] as const)("refuses a booked marker with %s before a record read or pipe start", async (_name, change) => {
    const f = fixture(change);
    expect(await f.h.windows(7, false, undefined, false, "booked-read")).toHaveProperty("unavailable");
    expect(f.read).not.toHaveBeenCalled();
    expect(f.spawn).not.toHaveBeenCalled();
  });

  it.each([
    ["missing record", null], ["wrong kind", { kind: "server" }], ["wrong PID", { pid: 8 }],
    ["wrong lane", { lane: "W3" }], ["missing lane", { lane: undefined }], ["no creation", { created: undefined }],
    ["bad creation", { created: 0 }], ["fractional creation", { created: 1000.5 }], ["string creation", { created: "1000" }],
    ["Default", { desktop: "Default" }], ["driver desktop", { desktop: "ArmaBookedHidden" }],
    ["wrong case", { desktop: `Emcp-${"A".repeat(32)}` }], ["trailing newline", { desktop: `${privateDesktop}\n` }],
  ] as const)("does not write a request for %s", async (_name, change) => {
    const f = fixture({}, change ? { ...record, ...change } : null);
    expect(await f.h.windows(7, false, undefined, false, "booked-read")).toHaveProperty("unavailable");
    expect(f.spawn).not.toHaveBeenCalled();
  });

  it("refuses the caller's mismatched creation", async () => {
    const f = fixture();
    expect(await f.h.windows(7, true, 1001, false, "booked-read")).toHaveProperty("unavailable");
    expect(f.spawn).not.toHaveBeenCalled();
  });
});

describe("caller values are taken once, when the method is called", () => {
  const boom = () => {
    throw new Error("a getter that throws");
  };

  it("ignores every change the caller makes to its arguments and arrays after the call", async () => {
    const f = fake(() => undefined);
    const isKnownPid = vi.fn((_pid: number, _ms: number, _images?: readonly string[]) => true);
    const h = createHelper({ spawn: f.spawn, isKnownPid });
    const mine = { pid: 7, hwnd: 2, runtimeId: [42, 1], action: "set_value" as const, value: "x", images: ["Lane.exe"] };
    const first = h.foreground();
    const act = h.act(mine.pid, mine.hwnd, mine.runtimeId, mine.action, mine.value, mine.images);
    const tree = h.tree(mine.pid, mine.hwnd, 3, 4, mine.images);
    await settle();
    Object.assign(mine, { pid: 99, hwnd: 98, action: "invoke", value: "y" });
    mine.runtimeId[0] = 5;
    mine.runtimeId.push(6);
    mine.images[0] = "notepad.exe";
    mine.images.push("other.exe");
    reply(f.children[0], f.requests[0].id, {});
    await first;
    await settle();
    reply(f.children[0], f.requests[1].id, { done: "set_value" });
    expect(await act).toEqual({ done: "set_value" });
    await settle();
    reply(f.children[0], f.requests[2].id, { nodes: 1 });
    expect(await tree).toEqual({ nodes: 1 });
    expect(isKnownPid.mock.calls.map(([pid, , images]) => [pid, images])).toEqual([[7, ["Lane.exe"]], [7, ["Lane.exe"]]]);
    expect(f.requests.slice(1).map((r) => r.args)).toEqual([
      { images: ["Lane.exe"], pid: 7, hwnd: 2, runtimeId: [42, 1], action: "set_value", value: "x" },
      { images: ["Lane.exe"], pid: 7, hwnd: 2, maxDepth: 3, maxNodes: 4, budgetMs: expect.any(Number) },
    ]);
  });

  it("keeps the stock image list unchangeable, and refuses notepad.exe after an attempt during a lookup", async () => {
    const stock = [...KNOWN_IMAGES];
    const mutable = KNOWN_IMAGES as string[];
    const f = fake(() => ({}));
    let found!: (name: string) => void;
    const h = createHelper({ spawn: f.spawn, imageOf: () => new Promise<string>((r) => (found = r)) });
    const shot = h.capture(7, 2);
    expect(() => mutable.push("notepad.exe")).toThrow(TypeError);
    expect(() => (mutable[0] = "notepad.exe")).toThrow(TypeError);
    found("notepad.exe");
    expect(await shot).toEqual({ unavailable: expect.stringMatching(/^refused: PID 7 is not a running /) });
    expect(KNOWN_IMAGES).toEqual(stock);
    expect(f.spawn).not.toHaveBeenCalled();
  });

  it("gives the check its own copy of the stock images when the caller names none", async () => {
    const isKnownPid = vi.fn((_pid: number, _ms: number, _images?: readonly string[]) => false);
    await createHelper({ spawn: fake(() => ({})).spawn, isKnownPid }).capture(7, 2);
    const images = isKnownPid.mock.calls[0][2]!;
    expect(images).toEqual(KNOWN_IMAGES);
    expect(images).not.toBe(KNOWN_IMAGES);
    expect(Object.isFrozen(images)).toBe(true);
  });

  it.each([0, 1])("counts the time taken to read the caller's values: a getter that leaves %i ms starts no lookup", async (left) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const f = fake(() => ({}));
    const imageOf = vi.fn(async () => "ExampleWorkbench.exe");
    const h = createHelper({ spawn: f.spawn, imageOf });
    const images = Object.defineProperty(["a"], 0, {
      get: () => (vi.setSystemTime(Date.now() + TIMEOUT_MS.tree - left), "ExampleWorkbench.exe"),
    });
    expect(await h.tree(7, 2, 12, 500, images)).toEqual({ unavailable: "refused: PID 7 could not be checked within 8 s" });
    expect(imageOf).not.toHaveBeenCalled();
    expect(f.spawn).not.toHaveBeenCalled();
  });

  it("decides a check by the images given at the call, not as the caller changes them during a lookup", async () => {
    const images = ["Lane.exe"];
    let found!: (name: string) => void;
    const ok = admits(images, { imageOf: () => new Promise<string>((r) => (found = r)) });
    images[0] = "notepad.exe";
    found("notepad.exe");
    expect(await ok).toBe(false);
  });

  const slow = (then: () => string) =>
    Object.defineProperty(["a"], 0, { get: () => (vi.setSystemTime(Date.now() + TIMEOUT_MS.tree + 1), then()) });

  it("gives the deadline refusal, not the arguments one, when reading the values used up the time and then threw", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const f = fake(() => ({}));
    const imageOf = vi.fn(async () => "Lane.exe");
    const h = createHelper({ spawn: f.spawn, imageOf });
    expect(await h.tree(7, 2, 12, 500, slow(boom))).toEqual({ unavailable: "refused: PID 7 could not be checked within 8 s" });
    expect(imageOf).not.toHaveBeenCalled();
    expect(f.spawn).not.toHaveBeenCalled();
  });

  it.each<[string, () => string]>([["returned", () => "Lane.exe"], ["threw", boom]])(
    "refuses before queueing behind a busy helper when reading the values used up the time and %s",
    async (_how, then) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const f = fake(() => undefined);
      const isKnownPid = vi.fn(() => true);
      const h = createHelper({ spawn: f.spawn, isKnownPid });
      void h.foreground();
      await settle();
      expect(await h.tree(7, 2, 12, 500, slow(then))).toEqual({ unavailable: "refused: PID 7 could not be checked within 8 s" });
      await settle();
      expect(isKnownPid).not.toHaveBeenCalled();
      expect(f.requests.map((r) => r.verb)).toEqual(["foreground"]);
    }
  );

  it("takes value only for set_value", async () => {
    const f = fake(() => ({ done: "invoke" }));
    const h = createHelper({ spawn: f.spawn, isKnownPid: () => true });
    const toJSON = vi.fn();
    await h.act(7, 2, [1], "invoke", { toJSON } as unknown as string);
    expect(f.requests[0].args).toEqual({ images: KNOWN_IMAGES, pid: 7, hwnd: 2, runtimeId: [1], action: "invoke" });
    expect(toJSON).not.toHaveBeenCalled();
  });

  type H = ReturnType<typeof createHelper>;
  const coerced = vi.fn(() => 7);
  const object = { valueOf: coerced, toJSON: coerced, toString: coerced };
  const bad: unknown[] = [object, new Number(7), "7", 7n, null, NaN, Infinity, 1.5, 0, -1, 2 ** 53];

  it("refuses a PID or window handle that is not a positive safe integer, with no lookup and nothing written", async () => {
    const f = fake(() => ({}));
    const isKnownPid = vi.fn(() => true);
    const h = createHelper({ spawn: f.spawn, isKnownPid });
    for (const v of [...bad, undefined] as number[]) {
      const got = [h.windows(v), h.sample(v, 0), h.crashReporters(v), h.tree(v, 2), h.act(v, 2, [1], "invoke"), h.capture(v, 2), h.tree(7, v), h.act(7, v, [1], "invoke"), h.capture(7, v)];
      for (const r of await Promise.all(got)) expect(r, String(typeof v)).toEqual({ unavailable: expect.stringMatching(/ was not sent: its arguments are not valid$/) });
    }
    expect(isKnownPid).not.toHaveBeenCalled();
    expect(f.spawn).not.toHaveBeenCalled();
    expect(coerced).not.toHaveBeenCalled();
  });

  const o = object as never;
  it.each<[string, (h: H) => Promise<unknown>]>([
    ["names", (h) => h.windows(7, o)],
    ["a port object", (h) => h.sample(7, o)],
    ["a negative port", (h) => h.sample(7, -1)],
    ["a port over 65535", (h) => h.sample(7, 65536)],
    ["maxDepth", (h) => h.tree(7, 2, 26)],
    ["a maxDepth object", (h) => h.tree(7, 2, o)],
    ["maxNodes", (h) => h.tree(7, 2, 12, 0)],
    ["a runtimeId that is no array", (h) => h.act(7, 2, o, "invoke")],
    ["a runtimeId element", (h) => h.act(7, 2, [1, o], "invoke")],
    ["a hole in runtimeId", (h) => h.act(7, 2, new Array<number>(1), "invoke")],
    ["action", (h) => h.act(7, 2, [1], o)],
    ["value", (h) => h.act(7, 2, [1], "set_value", o)],
    ["a missing value", (h) => h.act(7, 2, [1], "set_value")],
    ["images that are no array", (h) => h.capture(7, 2, o)],
    ["an image element", (h) => h.tree(7, 2, 12, 500, [o])],
    ["a getter that throws in images", (h) => h.capture(7, 2, Object.defineProperty(["a"], 0, { get: boom }))],
  ])("refuses %s, with no lookup and nothing written", async (_what, call) => {
    const f = fake(() => ({}));
    const isKnownPid = vi.fn(() => true);
    const h = createHelper({ spawn: f.spawn, isKnownPid });
    expect(await call(h)).toEqual({ unavailable: expect.stringMatching(/ was not sent: its arguments are not valid$/) });
    expect(isKnownPid).not.toHaveBeenCalled();
    expect(f.spawn).not.toHaveBeenCalled();
    expect(coerced).not.toHaveBeenCalled();
  });

  describe("caps on the caller's arrays", () => {
    const invalidArgs = (verb: string) => ({ unavailable: `${verb} was not sent: its arguments are not valid` });
    const guarded = () => {
      const f = fake(() => ({}));
      const isKnownPid = vi.fn(() => true);
      return { f, isKnownPid, h: createHelper({ spawn: f.spawn, isKnownPid }) };
    };
    const traced = (target: unknown[], ...length: unknown[]) => {
      const trace = { length: 0, indexes: [] as number[], iterator: 0 };
      const proxy = new Proxy(target, {
        get(t, key, receiver) {
          if (key === "length") return trace.length++, length.length ? length[0] : t.length;
          if (key === Symbol.iterator) trace.iterator++;
          else if (typeof key === "string" && /^\d+$/.test(key)) trace.indexes.push(Number(key));
          return Reflect.get(t, key, receiver);
        },
      });
      return { proxy: proxy as never, trace };
    };
    const dense = <T>(n: number, item: T) => Array<T>(n).fill(item);
    type Call = (h: H, list: never) => Promise<unknown>;
    const runtimeIds: Call = (h, list) => h.act(7, 2, list, "invoke");
    const imageNames: Call = (h, list) => h.capture(7, 2, list);
    const lists: [string, Call, string, unknown][] = [
      ["runtimeId", runtimeIds, "act", 1],
      ["images", imageNames, "capture", "Lane.exe"],
    ];

    it("has the caps the order names", () => {
      expect([MAX_RUNTIME_ID, MAX_IMAGES, MAX_IMAGE_NAME]).toEqual([64, 64, 260]);
    });

    it.each(lists)("sends a dense %s of 64", async (name, call, _verb, item) => {
      const { f, h } = guarded();
      expect(await call(h, dense(64, item) as never)).toEqual({});
      expect(f.requests).toHaveLength(1);
      if (name === "runtimeId") expect(f.requests[0].args.runtimeId).toEqual(dense(64, 1));
    });

    it.each(lists)("refuses a dense %s of 65, with no lookup and nothing written", async (_name, call, verb, item) => {
      const { f, h, isKnownPid } = guarded();
      expect(await call(h, dense(65, item) as never)).toEqual(invalidArgs(verb));
      expect(isKnownPid).not.toHaveBeenCalled();
      expect(f.requests).toHaveLength(0);
      expect(f.spawn).not.toHaveBeenCalled();
    });

    it("sends an image name of 260 units", async () => {
      const { f, h } = guarded();
      expect(await h.capture(7, 2, ["a".repeat(260)])).toEqual({});
      expect(f.requests).toHaveLength(1);
    });

    it("refuses an image name of 261 units, with nothing written", async () => {
      const { f, h, isKnownPid } = guarded();
      expect(await h.capture(7, 2, ["Lane.exe", "a".repeat(261)])).toEqual(invalidArgs("capture"));
      expect(isKnownPid).not.toHaveBeenCalled();
      expect(f.requests).toHaveLength(0);
    });

    it.each(lists)("refuses a sparse %s of length 4294967295 with nothing written", async (_name, call, verb) => {
      const { f, h, isKnownPid } = guarded();
      const sparse: unknown[] = [];
      sparse.length = 4_294_967_295;
      expect(await call(h, sparse as never)).toEqual(invalidArgs(verb));
      expect(isKnownPid).not.toHaveBeenCalled();
      expect(f.requests).toHaveLength(0);
    });

    it.each(lists)("reads the length once and no item of a %s Proxy reporting 4294967295", async (_name, call, verb) => {
      const { f, h } = guarded();
      const { proxy, trace } = traced([], 4_294_967_295);
      expect(await call(h, proxy)).toEqual(invalidArgs(verb));
      expect(trace).toEqual({ length: 1, indexes: [], iterator: 0 });
      expect(f.requests).toHaveLength(0);
    });

    const valueOf = vi.fn(() => 2);
    it.each<[string, unknown]>([
      ["an object", { valueOf }],
      ["a string", "2"],
      ["negative", -1],
      ["a fraction", 1.5],
      ["NaN", NaN],
    ])("refuses a length that is %s, read once, with no item read or value coerced", async (_what, length) => {
      for (const [, call, verb, item] of lists) {
        const { f, h, isKnownPid } = guarded();
        const { proxy, trace } = traced([item, item], length);
        expect(await call(h, proxy)).toEqual(invalidArgs(verb));
        expect(trace).toEqual({ length: 1, indexes: [], iterator: 0 });
        expect(isKnownPid).not.toHaveBeenCalled();
        expect(f.requests).toHaveLength(0);
      }
      expect(valueOf).not.toHaveBeenCalled();
    });

    it.each(lists)("reads a valid %s Proxy by index, each item once in order, the length once, with no iterator", async (_name, call, _verb, item) => {
      const { f, h } = guarded();
      const { proxy, trace } = traced(dense(3, item));
      expect(await call(h, proxy)).toEqual({});
      expect(trace).toEqual({ length: 1, indexes: [0, 1, 2], iterator: 0 });
      expect(f.requests).toHaveLength(1);
    });

    it("gives the deadline refusal, not the arguments one, when a length getter used up the time and is over the cap", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const { f, h, isKnownPid } = guarded();
      const proxy = new Proxy<string[]>([], { get: (t, key) => (key === "length" ? (vi.setSystemTime(Date.now() + TIMEOUT_MS.tree + 1), 65) : Reflect.get(t, key)) });
      expect(await h.tree(7, 2, 12, 500, proxy)).toEqual({ unavailable: "refused: PID 7 could not be checked within 8 s" });
      expect(isKnownPid).not.toHaveBeenCalled();
      expect(f.requests).toHaveLength(0);
    });
  });

  it("checks the PID it writes", async () => {
    const f = fake(() => ({}));
    const checked: number[] = [];
    const h = createHelper({ spawn: f.spawn, isKnownPid: (pid) => (checked.push(pid), true) });
    let coercions = 0;
    const twoFaced = { valueOf: () => (coercions++, 7), toJSON: () => (coercions++, 99) };
    expect(await h.capture(twoFaced as unknown as number, 2)).toEqual({ unavailable: "capture was not sent: its arguments are not valid" });
    await h.capture(7, 2);
    expect(checked).toEqual([7, 7]);
    expect(f.requests.map((r) => r.args.pid)).toEqual([7]);
    expect(coercions).toBe(0);
  });
});

describe("helper script", () => {
  it("passes readable and unread app modal fields through the windows reply", async () => {
    const wins = [{ ...main, threadId: 75044, exStyle: 0 }, { ...modal, exStyle: null, threadId: null }];
    const f = fake(() => ({ wins }));
    const h = createHelper({ spawn: f.spawn });
    expect(await h.windows(7, true)).toEqual({ wins });
  });

  it("requests only bounded WM_GETTEXT and never simulates input, moves focus or evaluates text", () => {
    expect(HELPER_SCRIPT.match(/SendMessageTimeout\([^\r\n]+/g)).toEqual([
      "SendMessageTimeout(H h,uint msg,H count,StringBuilder text,uint flags,uint ms,out H result);",
      "SendMessageTimeout(h,0xd,(H)text.Capacity,text,2,100,out result)==H.Zero) Cut=true;",
    ]);
    const script = HELPER_SCRIPT.replace(/SendMessageTimeout\([^\r\n]+/g, "");
    for (const banned of ["SetForegroundWindow", "SendInput", "keybd_event", "mouse_event", "SendKeys", "PostMessage", "SendMessage", "SetFocus", "ShowWindow", "Invoke-Expression", "iex ", "ScriptBlock", "Stop-Process", "taskkill"])
      expect(script, banned).not.toContain(banned);
    expect([...HELPER_SCRIPT.matchAll(/Add-Type/g)]).toHaveLength(3);
  });

  it("writes only through the new file handle", () => {
    expect(HELPER_SCRIPT.match(/new System\.IO\.FileStream\(h, System\.IO\.FileAccess\.Write\)/g)).toHaveLength(1);
    const remaining = HELPER_SCRIPT.replace("new System.IO.FileStream(h, System.IO.FileAccess.Write)", "");
    for (const banned of ["Set-Content", "Out-File", "Add-Content", "WriteAll", "FileStream", "New-Item"]) expect(remaining, banned).not.toContain(banned);
    expect([...HELPER_SCRIPT.matchAll(/\.Save\(([^,]+),/g)].map((m) => m[1])).toEqual(["$mem"]);
  });

  it("is ASCII", () => {
    expect(HELPER_SCRIPT).toMatch(/^[\x00-\x7F]*$/);
  });

  it("checks EnumWindows: its error is kept and a false result throws", () => {
    expect(HELPER_SCRIPT).toContain('[DllImport("user32.dll", SetLastError = true)] public static extern bool EnumWindows(P f, IntPtr l);');
    expect(HELPER_SCRIPT).toMatch(/List<IntPtr> Top\(uint pid\) \{[^\n]*if \(!EnumWindows\([^\n]*\) \{ var e = Marshal\.GetLastWin32Error\(\); if \(e != 0\) throw new Exception\("refused: the window list could not be read \(EnumWindows failed, error " \+ e/);
  });

  it("builds the CrashReporter filter from the type-checked integer PID only", () => {
    expect(HELPER_SCRIPT).toContain("'crashReporters' { Reporters (Int $a.pid 'pid') }");
    const fn = HELPER_SCRIPT.slice(HELPER_SCRIPT.indexOf("function Reporters"), HELPER_SCRIPT.indexOf("function Target"));
    expect(fn).toContain(`-Filter "Name='CrashReporter.exe' AND ParentProcessId=$ppid"`);
    expect(fn).not.toContain("$a");
  });

  it("stops the tree read on its time budget and at the node and depth caps, and checks a capture's size first", () => {
    expect(HELPER_SCRIPT).toContain(WALK_SCRIPT);
    expect(HELPER_SCRIPT).toContain("(Int $a.budgetMs 'budgetMs'), 6500)");
    expect(HELPER_SCRIPT).toContain("$script:count -ge $maxNodes -or $depth -ge $maxDepth) { $script:truncated = $true");
    expect(HELPER_SCRIPT).toContain(PRESS_SCRIPT);
    expect(HELPER_SCRIPT).toContain(SIZE_SCRIPT);
    const capture = HELPER_SCRIPT.slice(HELPER_SCRIPT.indexOf("function Capture"));
    expect(capture.indexOf("CheckSize $w $ht")).toBeGreaterThan(0);
    expect(capture.indexOf("CheckSize $w $ht")).toBeLessThan(capture.indexOf("System.Drawing.Bitmap"));
    expect(capture.indexOf("CheckSize $w $ht")).toBeLessThan(capture.indexOf("PrintWindow"));
  });
});

describe("helper loader", () => {
  it("is exactly this text: one evaluation, behind the length, hash and UTF-8 checks, and nothing else", () => {
    expect(HELPER_LOADER.split("\n")).toEqual([
      "$EmcpIn=[Console]::OpenStandardInput()",
      "function EmcpTake($n){$b=New-Object byte[] $n;$i=0;while($i -lt $n){$r=$EmcpIn.Read($b,$i,$n-$i);if($r -le 0){return};$i+=$r};,$b}",
      "$EmcpHead=EmcpTake 16",
      "if($null -eq $EmcpHead){exit 2}",
      "$EmcpLen=[Text.Encoding]::ASCII.GetString($EmcpHead)",
      "if($EmcpLen -cnotmatch '^[0-9]{16}$'){exit 2}",
      "$EmcpLen=[long]$EmcpLen",
      "if($EmcpLen -eq 0 -or $EmcpLen -gt 1048576){exit 2}",
      "$EmcpBytes=EmcpTake $EmcpLen",
      "if($null -eq $EmcpBytes){exit 3}",
      "$script:EmcpHash=[BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($EmcpBytes)).Replace('-','').ToLowerInvariant()",
      `if($script:EmcpHash -cne '${sha(HELPER_SCRIPT)}'){exit 4}`,
      "try{$EmcpText=(New-Object Text.UTF8Encoding($false,$true)).GetString($EmcpBytes)}catch{exit 5}",
      "try{$EmcpRun=[ScriptBlock]::Create($EmcpText)}catch{exit 1}",
      "& $EmcpRun",
      "",
    ]);
  });

  it("is short enough for a command line", () => {
    expect(psArgs(HELPER_LOADER).join(" ").length).toBeLessThan(4000);
  });
});

describe("helper start", () => {
  const clock = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const silent = (answer: Answer = () => ({ wins: [] })) => fake(answer, { ready: false });
  const notStarted = (why: string) => ({ unavailable: `the helper did not start (${why})` });
  type Child = ReturnType<typeof fake>["children"][number];
  const sayReady = (c: Child, end = "\n") => void c.stdout.write(`${readyLine(c.frame)}${end}`);

  it("writes the frame first and no request before the ready line, which may come in parts and end in CRLF", async () => {
    const f = silent();
    const h = createHelper({ spawn: f.spawn });
    const read = h.windows(1);
    await settle();
    expect(f.spawn.mock.calls[0].slice(1)).toEqual([psArgs(HELPER_LOADER), { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] }]);
    const c = f.children[0];
    expect(c.frame.equals(frameOf(HELPER_SCRIPT))).toBe(true);
    expect(f.requests).toEqual([]);
    c.stdout.write(readyLine(c.frame).slice(0, 20));
    await settle();
    c.stdout.write(`${readyLine(c.frame).slice(20)}\r`);
    await settle();
    expect(f.requests).toEqual([]);
    c.stdout.write("\n");
    expect(await read).toEqual({ wins: [] });
    expect(f.requests).toHaveLength(1);
  });

  it.each([
    ["a ready line with another hash", `{"ready":"${"0".repeat(64)}"}\n`, "wrong script"],
    ["a reply line before ready", `{"id":1,"ok":true,"result":{"wins":[]}}\n`, "unexpected output"],
    ["another line", "noise\n", "unexpected output"],
    ["a ready line with more after the record", `{"ready":"${"0".repeat(64)}"} \n`, "wrong script"],
    ["too much before a newline", "x".repeat(257), "unexpected output"],
  ])("does not start on %s: the job fails once and the queued one runs on a new helper", async (_name, out, why) => {
    const f = silent();
    const h = createHelper({ spawn: f.spawn });
    const first = h.windows(1);
    const second = h.windows(2);
    await settle();
    f.children[0].stdout.write(out);
    expect(await first).toEqual(notStarted(why));
    expect(f.children[0].kill).toHaveBeenCalled();
    await settle();
    expect(f.spawn).toHaveBeenCalledTimes(2);
    expect(f.requests).toEqual([]);
    sayReady(f.children[1]);
    expect(await second).toEqual({ wins: [] });
    expect(f.requests.map((r) => r.args.pid)).toEqual([2]);
  });

  it.each([
    [2, "bad header"],
    [3, "short script"],
    [4, "hash mismatch"],
    [5, "invalid UTF-8"],
    [1, "exit 1"],
    [0, "exit 0"],
  ])("names the exit code %i of a helper that ends before ready", async (code, why) => {
    const f = silent();
    const read = createHelper({ spawn: f.spawn }).windows(1);
    await settle();
    f.children[0].emit("exit", code, null);
    f.children[0].emit("close", code);
    expect(await read).toEqual(notStarted(why));
    expect(f.requests).toEqual([]);
  });

  it("fails the start on a spawn error", async () => {
    const f = silent();
    const read = createHelper({ spawn: f.spawn }).windows(1);
    await settle();
    f.children[0].emit("error", new Error("boom"));
    expect(await read).toEqual(notStarted("boom"));
  });

  it.each([
    ["its output ending", (c: Child) => void c.stdout.end()],
    ["a failed stdin write", (c: Child) => void c.stdin.emit("error", new Error("EPIPE"))],
  ])("keeps the exit code reported after %s, settles once and fails no other job", async (_name, break_) => {
    const f = silent();
    const h = createHelper({ spawn: f.spawn });
    const first = h.windows(1);
    const second = h.windows(2);
    let got: unknown;
    void first.then((r) => (got = r));
    await settle();
    break_(f.children[0]);
    await settle();
    expect(got).toBeUndefined();
    f.children[0].emit("close", 4);
    expect(await first).toEqual(notStarted("hash mismatch"));
    await settle();
    expect(f.spawn).toHaveBeenCalledTimes(2);
    sayReady(f.children[1]);
    expect(await second).toEqual({ wins: [] });
    expect(f.requests.map((r) => r.args.pid)).toEqual([2]);
  });

  it.each([
    ["its output ended", (c: Child) => void c.stdout.end()],
    ["stdin write failed", (c: Child) => void c.stdin.emit("error", new Error("EPIPE"))],
    ["no ready line within 8 s", () => {}],
  ])("settles by the startup deadline when no exit code arrives (%s)", async (why, break_) => {
    clock();
    const f = silent();
    const h = createHelper({ spawn: f.spawn });
    let got: unknown;
    void h.sample(1, 0).then((r) => (got = r));
    await settle();
    break_(f.children[0]);
    await settle();
    await vi.advanceTimersByTimeAsync(START_MS - 1);
    expect(got).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(START_MS).toBe(8000);
    expect(got).toEqual(notStarted(why));
    expect(f.children[0].kill).toHaveBeenCalled();
    expect(f.requests).toEqual([]);
  });

  it("takes no ready line at the startup deadline, before its timer: nothing is written", async () => {
    clock();
    const f = silent();
    const read = createHelper({ spawn: f.spawn }).sample(1, 0);
    await settle();
    vi.setSystemTime(Date.now() + START_MS);
    sayReady(f.children[0]);
    expect(await read).toEqual(notStarted("no ready line within 8 s"));
    await settle();
    expect(f.requests).toEqual([]);
    expect(f.children[0].kill).toHaveBeenCalled();
    expect(f.spawn).toHaveBeenCalledTimes(1);
  });

  const lateStart = async () => {
    clock();
    const f = silent((r) => (r.verb === "sample" ? { alive: false } : { done: true }));
    const checks: ((ok: boolean) => void)[] = [];
    const h = createHelper({ spawn: f.spawn, isKnownPid: () => new Promise<boolean>((r) => checks.push(r)) });
    const tree = h.tree(7, 2);
    await vi.advanceTimersByTimeAsync(5000);
    checks[0](true);
    await settle();
    expect(f.spawn).toHaveBeenCalledTimes(1);
    return { f, h, tree, checks };
  };

  it("writes nothing when ready arrives at the request's deadline, before its timer", async () => {
    const { f, tree, checks } = await lateStart();
    vi.setSystemTime(Date.now() + TIMEOUT_MS.tree - 5000);
    sayReady(f.children[0]);
    expect(await tree).toEqual({ unavailable: "tree was still waiting for the helper after 8 s" });
    await settle();
    expect(f.requests).toEqual([]);
    expect(checks).toHaveLength(1);
  });

  it("retires the starting helper with an expired request; its late events reach nothing of the next one", async () => {
    const { f, h, tree } = await lateStart();
    let got: unknown;
    void h.sample(1, 0).then((r) => (got = r));
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS.tree - 5000);
    expect(await tree).toEqual({ unavailable: "tree was still waiting for the helper after 8 s" });
    const [old] = f.children;
    expect(old.kill).toHaveBeenCalled();
    await settle();
    expect(f.spawn).toHaveBeenCalledTimes(2);
    sayReady(old);
    await vi.advanceTimersByTimeAsync(5000);
    old.emit("close", 4);
    old.emit("error", new Error("late"));
    await settle();
    expect(got).toBeUndefined();
    expect(f.requests).toEqual([]);
    expect(f.children[1].kill).not.toHaveBeenCalled();
    sayReady(f.children[1]);
    await settle();
    expect(got).toEqual({ alive: false });
    expect(f.requests.map((r) => r.verb)).toEqual(["sample"]);
  });

  it.each(["the ready line", "the timer"])("starts a fresh helper after a request expired while starting, when %s comes first at its deadline", async (first) => {
    const { f, h, tree } = await lateStart();
    const [old] = f.children;
    if (first === "the timer") await vi.advanceTimersByTimeAsync(TIMEOUT_MS.tree - 5000);
    else vi.setSystemTime(Date.now() + TIMEOUT_MS.tree - 5000);
    sayReady(old);
    expect(await tree).toEqual({ unavailable: "tree was still waiting for the helper after 8 s" });
    expect(old.kill).toHaveBeenCalled();
    const next = h.sample(1, 0);
    await settle();
    expect(f.spawn).toHaveBeenCalledTimes(2);
    expect(f.requests).toEqual([]);
    sayReady(f.children[1]);
    expect(await next).toEqual({ alive: false });
    expect(f.requests.map((r) => r.verb)).toEqual(["sample"]);
  });

  it.each([
    ["its exit code", 4, "hash mismatch"],
    ["the failed write", undefined, "stdin write failed"],
  ])("keeps the start after a frame write that throws, and names %s", async (_name, code, why) => {
    clock();
    const f = silent();
    const spawn = ((exe: string, args: string[], o: object) => {
      const c = f.spawn(exe, args, o) as unknown as Child;
      c.stdin.write = () => {
        throw new Error("EPIPE");
      };
      return c;
    }) as unknown as typeof f.spawn;
    let got: unknown;
    void createHelper({ spawn }).sample(1, 0).then((r) => (got = r));
    await settle();
    expect(got).toBeUndefined();
    expect(f.children[0].kill).not.toHaveBeenCalled();
    f.children[0].frame = frameOf(HELPER_SCRIPT);
    sayReady(f.children[0]);
    await settle();
    expect(got).toBeUndefined();
    if (code === undefined) await vi.advanceTimersByTimeAsync(START_MS);
    else f.children[0].emit("close", code);
    await settle();
    expect(got).toEqual(notStarted(why));
    expect(f.requests).toEqual([]);
  });

  it("names the exit code at the startup deadline when 'close' comes only after it", async () => {
    clock();
    const f = silent();
    const got: unknown[] = [];
    void createHelper({ spawn: f.spawn }).sample(1, 0).then((r) => got.push(r));
    await settle();
    f.children[0].stdout.end();
    await settle();
    f.children[0].emit("exit", 4, null);
    await vi.advanceTimersByTimeAsync(START_MS);
    f.children[0].emit("close", 4);
    await settle();
    expect(got).toEqual([notStarted("hash mismatch")]);
    expect(f.requests).toEqual([]);
  });

  const TREE_LATE = { unavailable: "tree was still waiting for the helper after 8 s" };
  it.each([
    ["EOF, exit(4), job deadline, close", ["eof", "exit4", "deadline", "close"], notStarted("hash mismatch")],
    ["EOF, job deadline, exit(4), close", ["eof", "deadline", "exit4", "close"], TREE_LATE],
    ["exit(1), ready, close", ["exit1", "ready", "close"], notStarted("exit 1")],
  ])("answers by the first terminal event: %s", async (_name, events, want) => {
    const { f, h, tree } = await lateStart();
    const got: unknown[] = [];
    void tree.then((r) => got.push(r));
    void h.sample(1, 0);
    const [old] = f.children;
    let code = 4;
    for (const event of events) {
      if (event === "eof") old.stdout.end();
      else if (event === "deadline") await vi.advanceTimersByTimeAsync(TIMEOUT_MS.tree - 5000);
      else if (event === "ready") sayReady(old);
      else if (event === "close") old.emit("close", code);
      else old.emit("exit", (code = Number(event.slice(4))), null);
      await settle();
    }
    expect(got).toEqual([want]);
    expect(f.requests).toEqual([]);
    expect(f.spawn).toHaveBeenCalledTimes(2);
  });

  it("fails the waiting request once and writes nothing: ready, exit(1) before the request is written", async () => {
    const f = silent();
    const checks: ((ok: boolean) => void)[] = [];
    const h = createHelper({ spawn: f.spawn, isKnownPid: () => new Promise<boolean>((r) => checks.push(r)) });
    const got: unknown[] = [];
    void h.capture(7, 2).then((r) => got.push(r));
    void h.windows(1);
    checks[0](true);
    await settle();
    sayReady(f.children[0]);
    await settle();
    expect(checks).toHaveLength(2);
    f.children[0].emit("exit", 1, null);
    await settle();
    expect(got).toEqual([notStarted("exit 1")]);
    checks[1](true);
    f.children[0].emit("close", 1);
    await settle();
    expect(got).toHaveLength(1);
    expect(f.requests).toEqual([]);
    expect(f.spawn).toHaveBeenCalledTimes(2);
  });

  it("reports the PID check, not the start, when the check after ready runs past the deadline", async () => {
    clock();
    const f = silent();
    let calls = 0;
    const read = createHelper({ spawn: f.spawn, isKnownPid: () => (calls++ ? new Promise<boolean>(() => {}) : true) }).capture(7, 2);
    await settle();
    sayReady(f.children[0]);
    await settle();
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS.capture);
    expect(await read).toEqual({ unavailable: "refused: PID 7 could not be checked within 15 s" });
    expect(f.requests).toEqual([]);
  });

  it("takes no script from its caller: the arguments and the frame are always its own", async () => {
    const f = fake(() => ({ wins: [] }));
    const deps = { spawn: f.spawn, script: "'other'" };
    expect(await createHelper(deps).windows(1)).toEqual({ wins: [] });
    expect(f.spawn.mock.calls[0][1]).toEqual(psArgs(HELPER_LOADER));
    expect(f.children[0].frame.equals(frameOf(HELPER_SCRIPT))).toBe(true);
  });

  it("checks a guarded PID again after the start and writes nothing when it no longer passes", async () => {
    const f = silent();
    const answers = [true, false];
    const isKnownPid = vi.fn(() => answers.shift()!);
    const read = createHelper({ spawn: f.spawn, isKnownPid }).capture(7, 2);
    await settle();
    expect(isKnownPid).toHaveBeenCalledTimes(1);
    sayReady(f.children[0]);
    expect(await read).toEqual({ unavailable: expect.stringMatching(/^refused: PID 7 is not a running /) });
    expect(isKnownPid).toHaveBeenCalledTimes(2);
    expect(f.requests).toEqual([]);
  });

  it("reads, creates and writes nothing at the old script path or above it, whatever is there", async () => {
    const data = join(home.dir, ".enfusion-mcp");
    const outside = temp();
    mkdirSync(join(outside, "win-helper"));
    writeFileSync(join(outside, "win-helper", `${sha(HELPER_SCRIPT)}.ps1`), "foreign");
    const spies = [existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, realpathSync.native, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync].map((m) => vi.mocked(m as (...a: unknown[]) => unknown));
    const used = async () => {
      for (const m of spies) m.mockClear();
      const f = fake(() => ({ wins: [] }));
      expect(await createHelper({ spawn: f.spawn }).windows(1)).toEqual({ wins: [] });
      expect(f.spawn.mock.calls[0][1]).toEqual(psArgs(HELPER_LOADER));
      expect(f.spawn.mock.calls[0][1]).not.toContain("-File");
      return spies.flatMap((m) => m.mock.calls).filter((call) => String(call[0]).includes(".enfusion-mcp") || String(call[0]).includes(".ps1"));
    };
    cleanFixture(data, { recursive: true, force: true });
    expect(await used()).toEqual([]);
    expect(realFs.existsSync(data)).toBe(false);
    realFs.mkdirSync(data);
    symlinkSync(outside, join(data, "scratch"), "junction");
    try {
      expect(await used()).toEqual([]);
      expect(realFs.readFileSync(join(outside, "win-helper", `${sha(HELPER_SCRIPT)}.ps1`), "utf8")).toBe("foreign");
    } finally {
      unlinkSync(join(data, "scratch"));
    }
    expect(realFs.readFileSync(new URL("../../src/watchdog/win-helper.ts", import.meta.url), "utf8")).not.toMatch(/node:fs|node:os|"-File"/);
  });
});

const expecting = (bytes: string | Buffer) => HELPER_LOADER.replace(sha(HELPER_SCRIPT), sha(bytes));

const fixtureSpawn = (script: string, started: (child: ReturnType<typeof realSpawn>) => void = () => {}) =>
  ((exe: string, args: string[], o: object) => {
    expect(args).toEqual(psArgs(HELPER_LOADER));
    const loader = expecting(script).replace("{exit 4}", `{exit 4}\n$script:EmcpHash='${sha(HELPER_SCRIPT)}'`);
    const child = realSpawn(exe, psArgs(loader), o);
    const write = child.stdin!.write.bind(child.stdin!) as (data: string | Buffer) => boolean;
    let first = true;
    child.stdin!.write = ((data: string | Buffer) => {
      const out = first ? frameOf(script) : data;
      first = false;
      return write(out);
    }) as typeof child.stdin.write;
    started(child);
    return child;
  }) as unknown as typeof Spawn;

describe.skipIf(platform.value !== "win32")("helper start in PowerShell", { timeout: 120_000 }, () => {
  const MARK = "[Console]::Out.WriteLine('ran')";
  const header = (n: number) => String(n).padStart(16, "0");

  const load = (input: Buffer, loader = expecting(MARK), open = false) =>
    new Promise<{ code: number | null; out: string }>((done) => {
      const child = realSpawn("powershell", psArgs(loader), { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
      let out = "";
      child.stdout!.on("data", (d) => (out += d));
      child.stdin!.on("error", () => {});
      child.on("close", (code) => done({ code, out: out.trim() }));
      if (open) child.stdin!.write(input);
      else child.stdin!.end(input);
    });

  it("runs the script whose bytes match, also one of exactly the longest length", async () => {
    expect(await load(frameOf(MARK))).toEqual({ code: 0, out: "ran" });
    const longest = MARK.padEnd(1024 * 1024, " ");
    expect(await load(frameOf(longest), expecting(longest))).toEqual({ code: 0, out: "ran" });
  });

  it("exits 2 on a header that is not 16 digits, a length of 0 or one over the cap, and runs nothing", async () => {
    const heads = ["abcdefghijklmnop", header(0), header(1024 * 1024 + 1), `${header(MARK.length).slice(1)}\n`, `+${header(MARK.length).slice(1)}`, `0x${header(MARK.length).slice(2)}`];
    const got = await Promise.all(heads.map((head) => load(Buffer.from(head + MARK))));
    expect(got).toEqual(heads.map(() => ({ code: 2, out: "" })));
  });

  it("refuses a length over the cap at once, before any of the body, with stdin still open", async () => {
    const child = realSpawn("powershell", psArgs(HELPER_LOADER), { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    try {
      const closed = new Promise<number | null>((done) => child.on("close", done));
      child.stdout!.resume();
      await new Promise((r) => setTimeout(r, 5000));
      const sent = Date.now();
      child.stdin!.write(header(1024 * 1024 + 1));
      expect(await closed).toBe(2);
      expect(Date.now() - sent).toBeLessThan(2000);
    } finally {
      child.kill();
    }
  });

  it("exits 2 on end of input inside the header and 3 inside the script, and runs nothing", async () => {
    const frame = frameOf(MARK);
    for (let from = 0; from < 16; from += 4)
      expect(await Promise.all([0, 1, 2, 3].map((i) => load(frame.subarray(0, from + i)))), `from ${from}`).toEqual(Array(4).fill({ code: 2, out: "" }));
    const cuts = [16, 17, frame.length - 1];
    expect(await Promise.all(cuts.map((n) => load(frame.subarray(0, n))))).toEqual(cuts.map(() => ({ code: 3, out: "" })));
  });

  it("exits 4 on one byte that differs and 5 on invalid UTF-8 with a matching hash, and runs nothing", async () => {
    expect(await load(frameOf(MARK.replace("ran", "rbn")))).toEqual({ code: 4, out: "" });
    const bad = Buffer.concat([Buffer.from(`${MARK} # `), Buffer.from([0xff])]);
    expect(await load(frameOf(bad), expecting(bad))).toEqual({ code: 5, out: "" });
  });

  const real = (script?: string, change?: (frame: Buffer) => Buffer) => {
    const seen = { writes: [] as Buffer[], out: "", children: [] as ReturnType<typeof realSpawn>[] };
    const start = script === undefined ? realSpawn : fixtureSpawn(script);
    const spawn = ((exe: string, args: string[], o: object) => {
      const child = (start as typeof realSpawn)(exe, args, o);
      seen.children.push(child);
      child.stdout!.on("data", (d) => (seen.out += d));
      const write = child.stdin!.write.bind(child.stdin!) as (data: string | Buffer) => boolean;
      child.stdin!.write = ((data: string | Buffer) => {
        const first = !seen.writes.length;
        seen.writes.push(Buffer.from(data));
        if (!first || !change) return write(data);
        const frame = change(data as Buffer);
        write(frame);
        if (frame.length < (data as Buffer).length) child.stdin!.end();
        return true;
      }) as typeof child.stdin.write;
      return child;
    }) as unknown as typeof Spawn;
    return { h: createHelper({ spawn }), seen, kill: () => seen.children.forEach((c) => c.kill()) };
  };

  it("starts, says ready with the script's hash and answers; two helpers at once each have their own input", async () => {
    const both = [real(), real()];
    try {
      const got = await Promise.all(both.map((r) => r.h.windows(process.pid, true)));
      expect(got).toEqual([{ wins: [] }, { wins: [] }]);
      for (const { seen } of both) {
        const lines = seen.out.split(/\r?\n/);
        expect(lines[0]).toBe(`{"ready":"${sha(HELPER_SCRIPT)}"}`);
        expect(JSON.parse(lines[1])).toEqual({ id: 1, ok: true, result: { wins: [] } });
        expect(seen.writes).toHaveLength(2);
        expect(seen.writes[0].equals(frameOf(HELPER_SCRIPT))).toBe(true);
      }
      console.log(`helper transcript:\n${both[0].seen.out.trim()}`);
    } finally {
      for (const r of both) r.kill();
    }
  });

  it("rejects invalid or missing desktops for a process-bound title read", async () => {
    const r = real();
    try {
      const proc = await processInfoAsync(process.pid);
      expect(proc?.created).toBeGreaterThan(0);
      const created = proc!.created;
      const missing = `Emcp-${randomBytes(16).toString("hex")}`;
      expect(await r.h.mainTitles(process.pid, created, "not-a-launch-desktop")).toMatchObject({
        unavailable: expect.stringContaining("desktop or start time is not valid"),
      });
      expect(await r.h.mainTitles(process.pid, created, missing)).toMatchObject({
        unavailable: expect.stringContaining("desktop could not be opened"),
      });
      expect(await r.h.mainTitles(process.pid, created + 1, missing)).toMatchObject({
        unavailable: expect.stringContaining("not the one that was checked"),
      });
    } finally {
      r.kill();
    }
  });

  it.each([
    ["a bad header", "bad header", (f: Buffer) => Buffer.concat([Buffer.from("x"), f.subarray(1)])],
    ["a short script", "short script", (f: Buffer) => f.subarray(0, f.length - 5)],
    ["a changed byte", "hash mismatch", (f: Buffer) => Buffer.concat([f.subarray(0, f.length - 1), Buffer.from(" ")])],
  ])("is unavailable with the reason after %s", async (_name, why, change) => {
    const r = real(undefined, change);
    try {
      expect(await r.h.sample(process.pid, 0)).toEqual({ unavailable: `the helper did not start (${why})` });
      expect(r.seen.out).toBe("");
      expect(r.seen.writes).toHaveLength(1);
    } finally {
      r.kill();
    }
  });

  it.each([
    ["does not parse", () => "function {"],
    ["fails to initialise", () => HELPER_SCRIPT.replace("UIAutomationClient, UIAutomationTypes, System.Drawing", "UIAutomationClient, NoSuchAssembly")],
  ])("never says ready and gets no request when the script %s", async (_name, script) => {
    expect(script()).not.toBe(HELPER_SCRIPT);
    const r = real(script());
    try {
      expect(await r.h.sample(process.pid, 0)).toEqual({ unavailable: "the helper did not start (exit 1)" });
      expect(r.seen.out).toBe("");
      expect(r.seen.writes).toHaveLength(1);
    } finally {
      r.kill();
    }
  });

  it("reads requests sent in one burst with the script whole, and also in small pieces", async () => {
    const bytes = Buffer.concat([frameOf(HELPER_SCRIPT), Buffer.from('{"id":41,"verb":"foreground"}\n{"id":42,"verb":"foreground"}\n')]);
    for (const size of [bytes.length, 1000]) {
      const child = realSpawn("powershell", psArgs(HELPER_LOADER), { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
      try {
        const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
        for (let from = 0; from < bytes.length; from += size) child.stdin!.write(bytes.subarray(from, from + size));
        child.stdin!.end();
        const got: object[] = [];
        for (let line = await lines.next(); !line.done; line = await lines.next()) got.push(JSON.parse(line.value));
        expect(got, `pieces of ${size}`).toMatchObject([{ ready: sha(HELPER_SCRIPT) }, { id: 41, ok: true }, { id: 42, ok: true }]);
      } finally {
        child.kill();
      }
    }
  });

  it.for(["AllSigned", "Restricted"])("starts and answers under an effective %s policy", async (wanted, ctx) => {
    const args = ["-ExecutionPolicy", wanted, ...psArgs(`[Console]::Error.WriteLine('EMCP-POLICY=' + (Get-ExecutionPolicy))\n${HELPER_LOADER}`)];
    const child = realSpawn("powershell", args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    try {
      const marker = new Promise<string | undefined>((done) => {
        let err = "";
        child.stderr!.on("data", (d) => {
          const found = /EMCP-POLICY=(\w+)\r?\n/.exec((err += d));
          if (found) done(found[1]);
        });
        child.stderr!.on("end", () => done(undefined));
      });
      const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
      child.stdin!.on("error", () => {});
      child.stdin!.write(frameOf(HELPER_SCRIPT));
      child.stdin!.write(`{"id":7,"verb":"sample","args":{"pid":${process.pid},"port":0}}\n`);
      const policy = await marker;
      expect(policy, "the child reported no policy").toBeDefined();
      if (policy !== wanted) return ctx.skip(`BLOCKED: the effective policy is ${policy}, not ${wanted}`);
      const line = async () => JSON.parse(((await lines.next()).value as string | undefined) ?? "null");
      const first = await line();
      const second = await line();
      console.log(`policy test ${wanted}: effective policy in the helper's process: ${policy}; ready ${JSON.stringify(first)}; reply id ${second?.id} ok ${second?.ok}`);
      expect(first).toEqual({ ready: sha(HELPER_SCRIPT) });
      expect(second).toMatchObject({ id: 7, ok: true, result: { alive: true } });
      expect(second.result).not.toHaveProperty("crsUnread");
    } finally {
      child.kill();
    }
  });
});

type Start = { args: string[]; frame: Buffer };
function startArgs(script: string): Start {
  return { args: psArgs(expecting(script)), frame: frameOf(script) };
}

function raw(script: string, start?: Start) {
  const child = realSpawn("powershell", start?.args ?? psArgs(script), { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  if (start) child.stdin!.write(start.frame);
  const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
  const line = async () => JSON.parse((await lines.next()).value as string);
  let starting = !!start;
  const next = async () => {
    if (starting) {
      starting = false;
      expect(await line()).toEqual(JSON.parse(readyLine(start!.frame)));
    }
    return line();
  };
  return {
    child,
    next,
    ask: (line: string | object) => {
      child.stdin!.write(`${typeof line === "string" ? line : JSON.stringify(line)}\n`);
      return next();
    },
    ended: () => new Promise<number | null>((done) => child.on("exit", done)),
  };
}

describe.skipIf(platform.value !== "win32")("booked native routing with stubbed Win32", () => {
  it("pins the process, opens only its selected desktop, and closes the handle on every enumeration path", { timeout: 60_000 }, async () => {
    const stubs = {
      OpenProcess: 'public static H OpenProcess(uint a,bool i,uint p) { Listed=false; Trace.Add("pin:" + p); return (H)9; }',
      WaitForSingleObject: 'static uint WaitForSingleObject(H h,uint ms) { return Mode=="exit" && Listed ? 0u : 258u; }',
      GetProcessTimes: 'static bool GetProcessTimes(H h,out long c,out long e,out long k,out long u) { c=116444736010000000L; e=k=u=0; return true; }',
      CloseHandle: 'public static bool CloseHandle(H h) { Trace.Add("unpin"); return true; }',
      EnumWindows: 'public static bool EnumWindows(P f,H l) { Trace.Add("fallback"); throw new Exception("implicit enumeration"); }',
      OpenDesktop: 'public static H OpenDesktop(string name,uint flags,bool inherit,uint access) { Trace.Add("open:" + name + ":" + access); return Mode=="open failure" ? H.Zero : (H)42; }',
      CloseDesktop: 'public static bool CloseDesktop(H h) { if(h!=(H)42) throw new Exception("wrong close handle"); Trace.Add("close"); return true; }',
      EnumDesktopWindows: `static bool EnumDesktopWindows(H h,P f,H l) {
        if(h!=(H)42) throw new Exception("wrong desktop handle"); Trace.Add("enum");
        if(Mode=="enum failure") return false;
        f((H)2,l); f((H)3,l);
        if(Mode!="no target") f((H)1,l); Listed=true;
        return true;
      }`,
      GetWindowThreadProcessId: `static uint GetWindowThreadProcessId(H h,out uint p) {
        p=h==(H)2 ? 8u : 7u;
        if(Mode=="unread owner" && h==(H)2 || Mode=="lost HWND" && h==(H)1 && Listed) return 0;
        if(Mode=="unread owning HWND" && h==(H)2 && Listed) return 0;
        return 42;
      }`,
      IsWindowVisible: "public static bool IsWindowVisible(H h) { return h!=(H)3; }",
      IsWindowEnabled: "public static bool IsWindowEnabled(H h) { return true; }",
      IsHungAppWindow: "public static bool IsHungAppWindow(H h) { return false; }",
      GetWindow: "static H GetWindow(H h,uint command) { return (H)2; }",
      GetWindowLong: "static int GetWindowLong(H h,int index) { return 1; }",
      GetWindowTextLength: "static int GetWindowTextLength(H h) { return 7; }",
      GetWindowText: 'static int GetWindowText(H h,StringBuilder s,int n) { Trace.Add("text:"+h); s.Append("Editor"); return 6; }',
      GetClassName: 'static int GetClassName(H h,StringBuilder s,int n) { Trace.Add("class:"+h); s.Append("Qt"); return 2; }',
    };
    let script = HELPER_SCRIPT;
    for (const [name, stub] of Object.entries(stubs)) {
      const declaration = new RegExp(`^.* extern .*\\b${name}\\([^\\n]*;`, "m");
      expect(script).toMatch(declaration);
      script = script.replace(declaration, () => `  ${stub}`);
    }
    script = script
      .replace("public class EmcpHelper {", 'public class EmcpHelper {\n  public static string Mode; static bool Listed;\n  public static List<string> Trace=new List<string>();')
      .replace("'windows' {", "'fixture' { $last=@([EmcpHelper]::Trace); [EmcpHelper]::Trace.Clear(); [EmcpHelper]::Mode=$a.mode; @{ trace=$last } }\n      'windows' {");
    const h = raw(script, startArgs(script));
    try {
      const fixture = async (mode: string) => {
        const r = await h.ask({ id: 2, verb: "fixture", args: { mode } });
        expect(r).toMatchObject({ ok: true });
        return r.result.trace;
      };
      const list = (args = {}) =>
        h.ask({ id: 1, verb: "windows", args: { pid: 7, names: true, privateDesktop, created: 1000, ...args } });
      const open = `open:${privateDesktop}:65`;
      const read = ["pin:7", open, "enum"];
      for (const bound of [false, true]) {
        expect(await list({ names: !bound, bound })).toEqual({
          id: 1, ok: true, result: { wins: [{
            hwnd: 1, cls: "Qt", text: bound ? "" : "Editor", visible: true, hung: false, enabled: true,
            owner: 2, ownerEnabled: null, ...(!bound && { threadId: 42, exStyle: 1 }),
          }] },
        });
        expect(await fixture("")).toEqual([...read, "class:1", ...(!bound ? ["text:1"] : []), "close", "unpin"]);
      }
      for (const mode of ["open failure", "enum failure", "unread owner", "no target"]) {
        for (const args of [{}, { names: false, bound: true }]) {
          await fixture(mode);
          expect(await list(args), mode).toEqual({ id: 1, ok: false, error: expect.stringContaining("could not be read") });
          expect(await fixture("")).toEqual(mode === "open failure" ? ["pin:7", open, "unpin"] : [...read, "close", "unpin"]);
        }
      }
      await fixture("unread owning HWND");
      expect(await list()).toEqual({ id: 1, ok: false, error: "unread" });
      expect(await fixture("lost HWND")).toEqual([...read, "class:1", "text:1", "close", "unpin"]);
      expect(await list({ names: false })).toEqual({ id: 1, ok: false, error: "unread" });
      expect(await fixture("exit")).toEqual([...read, "close", "unpin"]);
      expect(await list()).toEqual({ id: 1, ok: false, error: "exited or unread" });
      expect(await fixture("")).toEqual([...read, "class:1", "text:1", "close", "unpin"]);
      expect(await list({ created: 1001 })).toMatchObject({ ok: false, error: expect.stringContaining("not the one that was checked") });
      expect(await fixture("")).toEqual(["pin:7", "unpin"]);
      for (const args of [{ privateDesktop: "Default" }, { privateDesktop: [privateDesktop] }, { privateDesktop: `${privateDesktop}\n` }, { desktop: "Default" }, { created: undefined }]) {
        expect(await list(args)).toMatchObject({ ok: false, error: expect.stringContaining("desktop or start time is not valid") });
        expect(await fixture("")).toEqual(["pin:7", "unpin"]);
      }
      for (const desktop of ["Default", privateDesktop]) {
        await fixture("no target");
        expect(await h.ask({ id: 1, verb: "windows", args: { pid: 7, created: 1000, desktop } }))
          .toEqual({ id: 1, ok: true, result: { wins: [] } });
        expect(await fixture("")).toEqual(["pin:7", `open:${desktop}:65`, "enum", "close", "unpin"]);
      }
    } finally {
      h.child.kill();
    }
  });
});

const SCRIPT_HOST = `while ($null -ne ($l = [Console]::In.ReadLine())) {
  $ps = [powershell]::Create()
  try { foreach ($o in $ps.AddScript([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($l))).Invoke()) { [Console]::Out.WriteLine($o) } }
  catch { [Console]::Out.WriteLine((ConvertTo-Json -Compress @{ hostError = "$_" })) }
  finally { $ps.Dispose() }
}`;

function sharedPowerShell() {
  let host: ReturnType<typeof raw>;
  beforeAll(() => void (host = raw(SCRIPT_HOST)));
  afterAll(() => void host.child.kill());
  return (script: string) => host.ask(Buffer.from(script, "utf8").toString("base64"));
}

describe.skipIf(platform.value !== "win32")("helper in PowerShell", () => {
  const once = sharedPowerShell();

  it("refuses an oversized capture", { timeout: 60_000 }, async () => {
    const got = await once(`${SIZE_SCRIPT}
$r = foreach ($s in @(@(4000, 4000), @(4001, 4000), @(100000, 100000), @(0, 5))) { try { CheckSize $s[0] $s[1]; 'ok' } catch { $_.Exception.Message } }
[Console]::Out.WriteLine((ConvertTo-Json -Compress @($r)))`);
    expect(got).toEqual([
      "ok",
      "refused: the window is 4001 x 4000 pixels, over the 16000000 pixel cap",
      "refused: the window is 100000 x 100000 pixels, over the 16000000 pixel cap",
      "refused: the window has no size",
    ]);
  });

  it("checks the pinned exe and creation time before reading, pressing or capturing", { timeout: 60_000 }, async () => {
    const setup = `function Born {1000}
function Tree {throw 'entered tree'}
function Act {throw 'entered act'}
function Capture {throw 'entered capture'}
while`;
    const script = HELPER_SCRIPT.replace("while ($null -ne ($line", () => `${setup} ($null -ne ($line`);
    const h = raw(script, startArgs(script));
    try {
      let id = 0;
      for (const verb of ["tree", "act", "capture"]) {
        const ask = (images: string[], created: number) => h.ask({ id: ++id, verb, args: { pid: process.pid, images, created } });
        expect((await ask(["other.exe"], 1000)).error).toBe("refused: the process image is not a known Workbench, game or server image");
        expect((await ask(["node.exe"], 2000)).error).toContain("not the one that was checked");
        expect((await ask(["node.exe"], 1000)).error).toBe(`entered ${verb}`);
      }
    } finally { h.child.kill(); }
  });

  it("filters names before reading them and refuses a foreign search result before Press", { timeout: 60_000 }, async () => {
    const setup = `function Target { [IntPtr]1 }
function Check { if($script:afterFails){throw 'unread'} }
function Press { $script:calls++ }
class StubAe {
  static [object]$ControlTypeProperty
  static [object]$root
  static [object] FromHandle($h){return [StubAe]::root}
}
$ae=[StubAe]
[StubAe]::ControlTypeProperty=[AutomationElement]::ControlTypeProperty
function El($p,$name,$n) {
  $e=[pscustomobject]@{Current=@{ProcessId=$p;Name=$name};n=$n}
  $e | Add-Member ScriptMethod GetRuntimeId {if($this.Current.ProcessId -ne $boundTo){throw 'foreign id read'};$this.n}
  $e
}
$root=El 7 root 1
$root | Add-Member ScriptMethod FindAll { ,$script:found }
[StubAe]::root=$root
$boundTo=7; $script:foreign=0; $script:calls=0
$own=El 7 mine 2; $other=El 99 other 3; $lost=El $null unread 4
$script:found=@($other,$own,$lost)
$names=@(Names $root ([ControlType]::Text)); $count=$script:foreign
$a=[pscustomobject]@{pid=7;hwnd=1;action='invoke';runtimeId=@(2)}
try{Act $a}catch{$why=$_.Exception.Message}
$before=$script:calls
$script:found=@($own); $script:afterFails=$true
$unconfirmed=Act $a
$script:afterFails=$false; $done=Act $a
$writer.WriteLine((ConvertTo-Json -Compress @{names=$names;count=$count;why=$why;before=$before;done=$done;unconfirmed=$unconfirmed;calls=$script:calls}));$writer.Flush()
while`;
    const script = HELPER_SCRIPT.replace("while ($null -ne ($line", () => `${setup} ($null -ne ($line`);
    const h = raw(script, startArgs(script));
    try {
      expect(await h.next()).toEqual({ names: ["mine"], count: 2, why: "refused: the window holds 2 element(s) of another process or with an unreadable process id; nothing was pressed", before: 0, calls: 2, done: { done: "invoke" }, unconfirmed: { done: "invoke", unconfirmed: "the window could not be read as Workbench-owned" } });
    } finally { h.child.kill(); }
  });

  it("returns a truncated tree within its budget from a slow provider", { timeout: 60_000 }, async () => {
    const got = await once(`${WALK_SCRIPT}
$boundTo=7
$el = [pscustomobject]@{ Current = [pscustomobject]@{ ProcessId=7; ControlType = [pscustomobject]@{ ProgrammaticName = 'ControlType.Pane' }; Name = 'n'; AutomationId = ''; ClassName = ''; IsEnabled = $true } }
$el | Add-Member ScriptMethod GetSupportedPatterns { ,@() }
$el | Add-Member ScriptMethod GetRuntimeId { 1 }
$walker = New-Object psobject
$walker | Add-Member ScriptMethod GetFirstChild { if ($slow -eq 'first') { Start-Sleep -Milliseconds $delay; return $null }; if ($slow -eq 'next') { return $el }; $null }
$walker | Add-Member ScriptMethod GetNextSibling { Start-Sleep -Milliseconds $delay; $el }
$maxDepth = 5; $maxNodes = 2000
function Run($slow, $delay, $budgetMs) {
  $clock = [Diagnostics.Stopwatch]::StartNew()
  $maxDepth = if ($slow -eq 'next') { 1 } else { 5 }
  $t = Walk $el
  [ordered]@{ nodes = $t.nodes; truncated = $t.truncated; incomplete = $script:incomplete; name = $t.root.name; ms = $clock.ElapsedMilliseconds }
}
[Console]::Out.WriteLine((ConvertTo-Json -Compress @{ first = (Run 'first' 1500 1000); next = (Run 'next' 100 1000); fast = (Run 'none' 0 30000) }))`);
    expect(got.first).toMatchObject({ nodes: 1, truncated: true, incomplete: true, name: "n" });
    expect(got.next).toMatchObject({ truncated: true, incomplete: true, name: "n" });
    expect(got.next.nodes).toBeGreaterThan(1);
    expect(got.next.ms).toBeLessThan(2500);
    expect(got.fast).toMatchObject({ nodes: 1, truncated: false, incomplete: false });
  });

  it("checks the tree bounds and reports a child that cannot be read", { timeout: 60_000 }, async () => {
    const got = await once(`$ErrorActionPreference = 'SilentlyContinue'
${WALK_SCRIPT}
$boundTo=7
function El($name) {
  $e = [pscustomobject]@{ Current = [pscustomobject]@{ ProcessId=7; ControlType = [pscustomobject]@{ ProgrammaticName = 'ControlType.Pane' }; Name = $name; AutomationId = ''; ClassName = ''; IsEnabled = $true } }
  $e | Add-Member ScriptMethod GetSupportedPatterns { ,@() }
  $e | Add-Member ScriptMethod GetRuntimeId { 1 }
  $e
}
$root = El 'root'; $gone = El 'gone'; $last = El 'last'
$gone | Add-Member ScriptMethod GetRuntimeId { throw 'gone' } -Force
$mute = El 'mute'
$mute.Current | Add-Member ScriptProperty Name { throw 'gone' } -Force
$odd = El 'odd'
$odd.Current | Add-Member ScriptProperty ControlType { throw 'gone' } -Force
$walker = New-Object psobject
$walker | Add-Member ScriptMethod GetFirstChild { param($e) if ($e.Current.Name -ceq 'root') { $script:first } }
$walker | Add-Member ScriptMethod GetNextSibling { param($e) if ($e.Current.Name -ceq 'sib') { throw 'gone' }; if ([object]::ReferenceEquals($e, $script:first)) { $last } }
$clock = [Diagnostics.Stopwatch]::StartNew(); $budgetMs = 30000
function Run($child, $maxDepth, $maxNodes) {
  $script:first = $child
  try { $t = Walk $root; [ordered]@{ nodes = $t.nodes; truncated = $t.truncated; incomplete = $script:incomplete; kids = @($t.root.children).Count } } catch { $_.Exception.Message }
}
$r = @((Run $last 5 0), (Run $last (-1) 5), (Run $last 26 5), (Run $last 5 2001), (Run $gone 5 1), (Run $gone 5 10), (Run $mute 5 10), (Run $odd 5 10), (Run (El 'ok') 0 10), (Run (El 'ok') 5 10), (Run (El 'sib') 5 10), (Run (El 'ok') 5 2))
[Console]::Out.WriteLine((ConvertTo-Json -Compress -Depth 5 $r))`);
    const bounds = "maxDepth must be 0 to 25 and maxNodes 1 to 2000";
    expect(got).toEqual([
      bounds,
      bounds,
      bounds,
      bounds,
      { nodes: 1, truncated: true, incomplete: true, kids: 0 },
      { nodes: 2, truncated: true, incomplete: true, kids: 1 },
      { nodes: 3, truncated: true, incomplete: true, kids: 2 },
      { nodes: 3, truncated: true, incomplete: true, kids: 2 },
      { nodes: 1, truncated: true, incomplete: false, kids: 0 },
      { nodes: 3, truncated: false, incomplete: false, kids: 2 },
      { nodes: 2, truncated: true, incomplete: true, kids: 1 },
      { nodes: 2, truncated: true, incomplete: true, kids: 1 },
    ]);
  });

  it("a bound walk reads the process id first and never reads or walks another or an unread process's element", { timeout: 60_000 }, async () => {
    const got = await once(`$ErrorActionPreference = 'SilentlyContinue'
${WALK_SCRIPT}
$boundTo=7
function El($id, $by) {
  $c = [pscustomobject]@{ id = $id; by = $by }
  $c | Add-Member ScriptProperty ProcessId { $script:log += "pid $($this.id)"; if ($this.by -eq -1) { throw 'gone' }; $this.by }
  foreach ($p in 'Name', 'AutomationId', 'ClassName') { $c | Add-Member ScriptProperty $p { $script:log += "read $($this.id)"; "n$($this.id)" } }
  $c | Add-Member ScriptProperty ControlType { $script:log += "read $($this.id)"; @{ ProgrammaticName = 'ControlType.Pane' } }
  $c | Add-Member ScriptProperty IsEnabled { $script:log += "read $($this.id)"; $true }
  $e = [pscustomobject]@{ id = $id; Current = $c; first = $null; next = $null }
  $e | Add-Member ScriptMethod GetSupportedPatterns { $script:log += "read $($this.id)"; ,@() }
  $e | Add-Member ScriptMethod GetRuntimeId { $script:log += "read $($this.id)"; $this.id }
  $e
}
$root = El 1 7; $own = El 2 7; $alien = El 3 99; $mute = El 4 -1; $last = El 5 7; $under = El 6 7
$root.first = $own; $own.next = $alien; $alien.next = $mute; $mute.next = $last; $alien.first = $under; $mute.first = $under
$walker = New-Object psobject
$walker | Add-Member ScriptMethod GetFirstChild { param($e) $script:log += "first $($e.id)"; $e.first }
$walker | Add-Member ScriptMethod GetNextSibling { param($e) $e.next }
$clock = [Diagnostics.Stopwatch]::StartNew(); $budgetMs = 30000; $maxDepth = 2; $maxNodes = 50
function Run($el, $boundTo) { $script:log = @(); $t = Walk $el; @{ tree = $t; keys = @($t.Keys); log = $script:log } }
$r = @{ bound = (Run $root 7); other = (Run $alien 7) }
[Console]::Out.WriteLine((ConvertTo-Json -Compress -Depth 8 $r))`);
    const { bound, other } = got;
    expect(bound.tree).toMatchObject({ nodes: 3, truncated: false, incomplete: false, foreign: 2 });
    expect(bound.tree.root.children.map((c: { name: string }) => c.name)).toEqual(["n2", "n5"]);
    for (const id of [3, 4]) expect(bound.log.filter((l: string) => l.endsWith(` ${id}`))).toEqual([`pid ${id}`]);
    expect(bound.log.filter((l: string) => l.endsWith(" 6"))).toEqual([]);
    for (const id of [1, 2, 5]) expect(bound.log.find((l: string) => l.endsWith(` ${id}`))).toBe(`pid ${id}`);
    expect(other.tree).toMatchObject({ nodes: 1, truncated: false, incomplete: false, foreign: 1, root: { type: "", name: "", children: [] } });
    expect(other.log).toEqual(["pid 3"]);
    expect(bound.keys).toEqual(["root", "nodes", "truncated", "incomplete", "foreign"]);
  });

  it("a depth cut at the node cap is not incomplete; a node skipped within the depth cap is", { timeout: 60_000 }, async () => {
    const got = await once(`${WALK_SCRIPT}
$boundTo=7
function El {
  $e = [pscustomobject]@{ Current = [pscustomobject]@{ ProcessId=7; ControlType = [pscustomobject]@{ ProgrammaticName = 'ControlType.Pane' }; Name = 'n'; AutomationId = ''; ClassName = ''; IsEnabled = $true }; first = $null; next = $null }
  $e | Add-Member ScriptMethod GetSupportedPatterns { ,@() }
  $e | Add-Member ScriptMethod GetRuntimeId { 1 }
  $e
}
$root = El; $pane = El; $root.first = $pane
$at = El; $pane.first = $at
foreach ($i in 2..198) { $at.next = El; $at = $at.next }
$at.first = El
$walker = New-Object psobject
$walker | Add-Member ScriptMethod GetFirstChild { param($e) $e.first }
$walker | Add-Member ScriptMethod GetNextSibling { param($e) $e.next }
$clock = [Diagnostics.Stopwatch]::StartNew(); $budgetMs = 30000; $maxDepth = 2
$r = @(foreach ($maxNodes in 200, 201, 199) { $t = Walk $root; [ordered]@{ nodes = $t.nodes; truncated = $t.truncated; incomplete = $script:incomplete } })
[Console]::Out.WriteLine((ConvertTo-Json -Compress $r))`);
    expect(got).toEqual([
      { nodes: 200, truncated: true, incomplete: false },
      { nodes: 200, truncated: true, incomplete: false },
      { nodes: 199, truncated: true, incomplete: true },
    ]);
  });

  it("refuses a tree read with no time left before any provider call", { timeout: 60_000 }, async () => {
    const stub = `class StubAe { static [object] FromHandle($h) { throw 'provider called' } }
$ae = [StubAe]
function Held { $true }
while`;
    const script = HELPER_SCRIPT.replace("while ($null -ne ($line", `${stub} ($null -ne ($line`);
    const h = raw(script, startArgs(script));
    try {
      const ask = (budgetMs: number) => h.ask({ id: 1, verb: "tree", args: { pid: process.pid, images: ["node.exe"], hwnd: 1, maxDepth: 1, maxNodes: 1, budgetMs } });
      for (const budgetMs of [0, -1500]) expect(await ask(budgetMs)).toEqual({ id: 1, ok: false, error: "no time left" });
      expect((await ask(1000)).error).toContain("provider called");
    } finally {
      h.child.kill();
    }
  });

  it("lists 0, 1 and 2 reporters of a PID and fails a read that fails", { timeout: 60_000 }, async () => {
    const int = HELPER_SCRIPT.slice(HELPER_SCRIPT.indexOf("function Int("), HELPER_SCRIPT.indexOf("function Bool("));
    const reporters = HELPER_SCRIPT.slice(HELPER_SCRIPT.indexOf("function Reporters"), HELPER_SCRIPT.indexOf("function Target"));
    const got = await once(`$ErrorActionPreference = 'SilentlyContinue'
${int}${reporters}function Get-CimInstance($c, $Filter) {
  if ($Filter -match '=13$') { Write-Error 'no list'; return }
  $n = [int]($Filter -replace '.*=') - 100
  for ($i = 1; $i -le $n; $i++) { @{ ProcessId = $i; ParentProcessId = $n + 100; CreationDate = [datetime]'2026-01-02Z' } }
}
$r = foreach ($p in 100, 101, 102, 13) { try { Reporters (Int $p 'pid') } catch { $_.Exception.Message } }
[Console]::Out.WriteLine((ConvertTo-Json -Compress -Depth 5 @($r)))`);
    const created = Date.parse("2026-01-02T00:00:00Z");
    const crs = (n: number) => ({ crs: Array.from({ length: n }, (_, i) => ({ pid: i + 1, ppid: 100 + n, created })) });
    expect(got).toEqual([crs(0), crs(1), crs(2), "no list"]);
  });

  it("answers a bad PID with an error and a PID without reporters with an empty list", { timeout: 60_000 }, async () => {
    const h = raw(HELPER_SCRIPT, startArgs(HELPER_SCRIPT));
    try {
      const ask = (pid: unknown) => h.ask({ id: 1, verb: "crashReporters", args: { pid } });
      for (const bad of ["7", 1.5, null, "1 OR 1=1"]) expect(await ask(bad), String(bad)).toEqual({ id: 1, ok: false, error: "pid must be an integer" });
      for (const bad of [-1, 0]) expect(await ask(bad), String(bad)).toEqual({ id: 1, ok: false, error: "pid must be a positive integer" });
      expect(await ask(999_999_999)).toEqual({ id: 1, ok: true, result: { crs: [] } });
    } finally {
      h.child.kill();
    }
  });

  it("reads a process's name, parent and creation time from one real row", { timeout: 60_000 }, async () => {
    expect(await processRecord(process.pid, 30_000)).toEqual({ pid: process.pid, ppid: expect.any(Number), name: expect.stringMatching(/^node\.exe$/i), created: expect.stringMatching(/^\d{18}$/) });
    expect(await processRecord(999_999_999, 30_000)).toBeUndefined();
  });

  it("reads a non-ASCII character of a process name as a question mark, and the creation time to 100 ns", { timeout: 60_000 }, async () => {
    let query = "";
    await processRecord(7, 1000, async (s) => ((query = s), ""));
    const got = await once(`function Get-CimInstance($c, $Filter) { [pscustomobject]@{ ProcessId = 7; ParentProcessId = 3; Name = 'Crash' + [char]0x212A + [char]0xAD + '.exe'; CreationDate = [datetime]'2026-01-02T00:00:00.1231239Z' } }
${query}`);
    expect(got).toEqual({ ProcessId: 7, ParentProcessId: 3, Name: "Crash??.exe", Created: String(621355968000000000n + BigInt(Date.parse("2026-01-02T00:00:00Z")) * 10_000n + 1_231_239n) });
  });

  it("refuses a reporter whose parent has a non-ASCII name, also for an allowlist that holds it as read", { timeout: 60_000 }, async () => {
    let query = "";
    await processRecord(3, 1000, async (s) => ((query = s), ""));
    const row = await once(`function Get-CimInstance($c, $Filter) { [pscustomobject]@{ ProcessId = 3; ParentProcessId = 1; Name = 'Lan' + [char]0xE9 + '.exe'; CreationDate = [datetime]'2026-01-02Z' } }
${query}`);
    const parent = (await processRecord(3, 1000, async () => JSON.stringify(row)))!;
    expect(parent.name).toBe("Lan?.exe");
    const cr = { pid: 7, ppid: 3, name: "CrashReporter.exe", created: parent.created };
    const lookups: Lookups = { imageOf: async () => cr.name, recordOf: async (p) => (p === 7 ? cr : parent) };
    for (const images of [["Lan?.exe"], ["Lan\u00E9.exe"]]) expect(await admits(images, lookups), images[0]).toBe(false);
  });

  it("touches an element only when it is confirmed under the window", { timeout: 60_000 }, async () => {
    const got = await once(`$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
${PRESS_SCRIPT}
function El($id, $parent) {
  $e = [pscustomobject]@{ id = $id; parent = $parent; Current=@{ProcessId=7} }
  $e | Add-Member ScriptMethod GetRuntimeId { $this.id }
  $e | Add-Member ScriptMethod GetCurrentPattern { $script:calls++; $p = New-Object psobject; $p | Add-Member ScriptMethod Invoke {}; $p }
  $e
}
$up = New-Object psobject
$up | Add-Member ScriptMethod GetParent { param($e) if ($e.parent -ceq 'throw') { throw 'gone' }; $e.parent }
$root = El 1 $null
$other = El 2 $root; $other.Current.ProcessId=99
$lost = El 3 $root; $lost.Current.ProcessId=$null
$r = foreach ($el in @((El 3 (El 2 $root)), (El 3 (El 2 $null)), (El 3 'throw'), (El 3 $other), $lost)) {
  $script:calls = 0
  try { Press $el $root $up @{ action = 'invoke' } 7; $m = 'done' } catch { $m = $_.Exception.Message }
  "$m|$script:calls"
}
[Console]::Out.WriteLine((ConvertTo-Json -Compress @($r)))`);
    const no = "refused: the element is not confirmed to be under that window|0";
    expect(got).toEqual(["done|1", no, no, no, no]);
  });

  it("reports the pattern call's exception as unconfirmed, not a pre-press refusal", async () => {
    const r = await once(`Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
${PRESS_SCRIPT}
$el=[pscustomobject]@{Current=@{ProcessId=7}}
$el | Add-Member ScriptMethod GetRuntimeId { 1 }
$pattern=New-Object psobject
$pattern | Add-Member ScriptMethod Invoke { throw 'provider failed' }
$el | Add-Member ScriptMethod GetCurrentPattern { $pattern }
try {$pattern.Invoke()}catch{$why=$_.Exception.Message}
try {Press $el $el $null @{action='invoke'} 7}catch{$line=$_.Exception.Message}
[Console]::Out.WriteLine((ConvertTo-Json -Compress @{line=$line;why=$why}))`);
    expect(r.why).toContain("provider failed");
    expect(r.line).toBe(`the pattern call failed: ${r.why}`);
  });

  it("answers a failed window enumeration with the failure and no list, for windows and sample", { timeout: 60_000 }, async () => {
    const native = '[DllImport("user32.dll", SetLastError = true)] public static extern bool EnumWindows(P f, IntPtr l);';
    expect(HELPER_SCRIPT).toContain(native);
    const failing = '[DllImport("kernel32.dll", SetLastError = true)] static extern void SetLastError(uint code); public static bool EnumWindows(P f, IntPtr l) { SetLastError(5); return false; }';
    const script = HELPER_SCRIPT.replace(native, failing);
    const h = raw(script, startArgs(script));
    try {
      const error = "refused: the window list could not be read (EnumWindows failed, error 5)";
      expect(await h.ask({ id: 1, verb: "windows", args: { pid: process.pid, names: false } })).toEqual({ id: 1, ok: false, error });
      expect(await h.ask({ id: 2, verb: "windows", args: { pid: process.pid, names: true } })).toEqual({ id: 2, ok: false, error });
      expect(await h.ask({ id: 3, verb: "sample", args: { pid: process.pid, port: 0 } })).toEqual({ id: 3, ok: false, error });
    } finally {
      h.child.kill();
    }
  });

  it("answers an empty list on a desktop without any window", { timeout: 60_000 }, async () => {
    const from = HELPER_SCRIPT.indexOf("using System; using System.Text;");
    const native = HELPER_SCRIPT.slice(from, HELPER_SCRIPT.indexOf('"@', from));
    expect(native).toContain("public static List<IntPtr> Top(uint pid)");
    const got = await once(`Add-Type @"
${native}
public class EmptyDesk {
  [D("user32",CharSet=CharSet.Unicode)] static extern H CreateDesktop(string n,H a,H b,int f,uint access,H s);
  [D("user32")] static extern bool SetThreadDesktop(H d);
  public static string Run() {
    string got="no desktop";
    var t=new System.Threading.Thread(()=>{
      var d=CreateDesktop("EmcpEmpty"+Guid.NewGuid().ToString("N"),H.Zero,H.Zero,0,0x10000000,H.Zero);
      if(d==H.Zero||!SetThreadDesktop(d)) return;
      try { got="listed "+EmcpHelper.Top(1).Count; } catch(Exception e) { got=e.Message; }
    });
    t.Start(); t.Join();
    return got;
  }
}
"@
[Console]::Out.WriteLine((ConvertTo-Json -Compress @{ got = [EmptyDesk]::Run() }))`);
    expect(got).toEqual({ got: "listed 0" });
  });

  it("answers a failed CrashReporter query as unread, never as no reporters", { timeout: 60_000 }, async () => {
    const stub = "function Get-CimInstance { [CmdletBinding()] param($ClassName, $Filter) Write-Error 'query failed' }\n";
    const from = "function Sample(";
    expect(HELPER_SCRIPT).toContain(from);
    const script = HELPER_SCRIPT.replace(from, () => stub + from);
    const h = raw(script, startArgs(script));
    try {
      const got = await h.ask({ id: 1, verb: "sample", args: { pid: process.pid, port: 0 } });
      expect(got).toMatchObject({ id: 1, ok: true, result: { alive: true, crsUnread: "refused: the CrashReporter list could not be read (query failed)" } });
      expect(got.result).not.toHaveProperty("crs");
    } finally {
      h.child.kill();
    }
  });

  it("answers bad lines with an error, keeps serving, and ends on stdin EOF", { timeout: 60_000 }, async () => {
    const h = raw(HELPER_SCRIPT, startArgs(HELPER_SCRIPT));
    try {
      for (const bad of ["not json", "", "[1]", "1", '{"id":"1","verb":"foreground"}', '[{"id":1,"verb":"foreground"}]'])
        expect(await h.ask(bad), bad).toMatchObject({ id: null, ok: false });
      for (const [bad, error] of [
        [`{"id":2,"verb":"windows","args":{"pid":${process.pid},"images":["node.exe"],"names":"True"}}`, "names must be true or false"],
        [`{"id":3,"verb":"foreground","args":false}`, "args must be an object"],
        [`{"id":3,"verb":"foreground","args":[]}`, "args must be an object"],
        [`{"id":3,"verb":"foreground","args":null}`, "args must be an object"],
        [`{"id":3,"verb":"sample","args":{"pid":${process.pid},"images":["node.exe"],"port":"0"}}`, "port must be an integer"],
        [`{"id":3,"verb":"act","args":{"pid":${process.pid},"images":["node.exe"],"hwnd":1,"runtimeId":1,"action":"invoke"}}`, "runtimeId must be an array"],
        [`{"id":3,"verb":"act","args":{"pid":${process.pid},"images":["node.exe"],"hwnd":1,"runtimeId":[1],"action":["invoke"]}}`, "refused: unknown action"],
      ])
        expect(await h.ask(bad), bad).toMatchObject({ ok: false, error });
      for (const id of ["1.5", "-1", "0", "9007199254740992"])
        expect(await h.ask(`{"id":${id},"verb":"foreground"}`), id).toMatchObject({ id: null, ok: false });
      for (const id of [2147483648, Number.MAX_SAFE_INTEGER]) expect(await h.ask({ id, verb: "foreground" })).toMatchObject({ id, ok: true });
      expect(await h.ask('{"id":3,"verb":"foreground"}')).toMatchObject({ id: 3, ok: true });
      expect(await h.ask({ id: 1, verb: "Foreground" })).toEqual({ id: 1, ok: false, error: "unknown verb" });
      expect(await h.ask({ id: 2, verb: "windows", args: { pid: "4; exit" } })).toEqual({ id: 2, ok: false, error: "pid must be an integer" });
      expect(await h.ask({ id: 3, verb: "windows", args: { pid: process.pid, names: true } })).toEqual({ id: 3, ok: true, result: { wins: [] } });
      const gone = "refused: the window is gone or is not a visible window of that process";
      for (const verb of ["capture"]) expect(await h.ask({ id: 4, verb, args: { pid: process.pid, images: ["node.exe"], hwnd: 1, maxDepth: 1, maxNodes: 1, budgetMs: 1000 } })).toEqual({ id: 4, ok: false, error: gone });
      expect(await h.ask({ id: 5, verb: "act", args: { pid: process.pid, images: ["node.exe"], hwnd: 1, runtimeId: [1], action: "invoke" } })).toEqual({ id: 5, ok: false, error: gone });
      expect(await h.ask({ id: 6, verb: "act", args: { pid: process.pid, images: ["node.exe"], hwnd: 1, runtimeId: [1], action: "set_value", value: "x".repeat(1025) } })).toMatchObject({ ok: false, error: expect.stringMatching(/1024/) });
      const fg = (await h.ask({ id: 7, verb: "foreground" })).result;
      expect(fg).toEqual({ hwnd: expect.any(Number), pid: expect.any(Number), title: expect.any(String) });
      if (fg.hwnd) expect(await h.ask({ id: 8, verb: "capture", args: { pid: process.pid, images: ["node.exe"], hwnd: fg.hwnd } })).toEqual({ id: 8, ok: false, error: gone });
      const me = (await h.ask({ id: 9, verb: "sample", args: { pid: process.pid, port: 0 } })).result;
      expect(me).toMatchObject({ alive: true, wins: [], start: expect.any(Number), ws: expect.any(Number), cpu: expect.any(Number) });
      expect(Array.isArray(me.crs)).toBe(true);
      expect((await h.ask({ id: 10, verb: "sample", args: { pid: 999_999_999, port: 0 } })).result).toEqual({ t: expect.any(Number), alive: false });
      const ended = h.ended();
      h.child.stdin!.end();
      expect(await ended).toBe(0);
    } finally {
      h.child.kill();
    }
  });

  it("reads the tree of, looks up an element in and captures a never-shown window", { timeout: 60_000 }, async () => {
    const check = " -or -not [EmcpHelper]::IsWindowVisible($h)";
    expect(HELPER_SCRIPT).toContain(check);
    const setup = `Add-Type -AssemblyName System.Windows.Forms
$form = New-Object Windows.Forms.Form
$form.Text = 'helper ' + [char]228 + [char]0x2028
$other = New-Object Windows.Forms.Form
$other.Text = 'Opening world'
$null = $other.Handle
$writer.WriteLine((ConvertTo-Json -Compress @{ pid = $PID; hwnd = $form.Handle.ToInt64() }))
$writer.Flush()
while`;
    const shownOnly = " && IsWindowVisible(h)";
    expect(HELPER_SCRIPT).toContain(shownOnly);
    const recheck = " -and [EmcpHelper]::IsWindowVisible($h)";
    expect(HELPER_SCRIPT).toContain(recheck);
    const script = HELPER_SCRIPT.replace(check, "").replace(recheck, "").replace(shownOnly, "").replace("while ($null -ne ($line", `${setup} ($null -ne ($line`);
    const h = raw(script, startArgs(script));
    try {
      const win = await h.next();
      let id = 0;
      const ask = (verb: string, args: object) => h.ask({ id: ++id, verb, args: { ...win, images: ["powershell.exe"], ...args } });
      const wins: { text: string }[] = (await ask("windows", { names: true })).result.wins;
      expect(wins.find((w) => w.text === "helper \u00e4\u2028")).toMatchObject({ hwnd: win.hwnd, cls: expect.any(String), visible: true, hung: false, enabled: true, owner: expect.any(Number) });
      expect(wins.find((w) => w.text === "Opening world")).toMatchObject({ children: expect.any(Array), buttons: expect.any(Array) });
      expect(await ask("tree", { maxDepth: 3, maxNodes: 0, budgetMs: 6500 })).toMatchObject({ ok: false, error: "maxDepth must be 0 to 25 and maxNodes 1 to 2000" });
      const full = (await ask("tree", { maxDepth: 3, maxNodes: 100, budgetMs: 6500 })).result;
      expect(full).toEqual({
        incomplete: false, foreign: 0, nodes: 1,
        truncated: false,
        root: { type: "Window", name: "helper \u00e4\u2028", automationId: expect.any(String), className: expect.any(String), enabled: expect.any(Boolean), patterns: expect.arrayContaining(["Window"]), runtimeId: expect.any(Array), children: [] },
      });
      const runtimeId = full.root.runtimeId;
      const mine = (await ask("windows", { names: false, bound: true })).result.wins.find((w: { hwnd: number }) => w.hwnd === win.hwnd);
      expect(mine).toMatchObject({ cls: expect.stringMatching(/./), text: "", visible: true, hung: false, enabled: true });
      expect(mine).not.toHaveProperty("unread");
      expect(full.foreign).toBe(0);
      expect(await ask("act", { runtimeId: [1, 2, 3], action: "invoke" })).toMatchObject({ ok: false, error: "refused: no element with that runtime id under that window" });
      expect(await ask("act", { runtimeId, action: "Invoke" })).toMatchObject({ ok: false, error: "refused: unknown action" });
      const noPattern = await ask("act", { runtimeId, action: "invoke" });
      expect(noPattern.ok).toBe(false);
      expect(noPattern.error).not.toMatch(/^refused/);
      const shot = (await ask("capture", {})).result;
      expect(shot.width).toBeGreaterThan(0);
      expect(shot.height).toBeGreaterThan(0);
      expect(Buffer.from(shot.png, "base64").subarray(1, 4).toString()).toBe("PNG");
    } finally {
      h.child.kill();
    }
  });
});

describe.skipIf(platform.value !== "win32")("window names in PowerShell", () => {
  const slice = (from: string, to: string) => HELPER_SCRIPT.slice(HELPER_SCRIPT.indexOf(from), HELPER_SCRIPT.indexOf(to));
  const once = sharedPowerShell();
  const run = async (script: string, start?: Start) => {
    if (!start) {
      expect(psArgs(script).join(" ").length).toBeLessThan(32_000);
      return once(script);
    }
    const h = raw(script, start);
    try {
      return await h.next();
    } finally {
      h.child.kill();
    }
  };
  type Win = { hwnd: number; text: string; enabled: boolean; owner: number; children?: { text: string }[]; buttons?: string[]; namesTruncated?: boolean };
  const unreadAppModalFields = `  static [object] ThreadId([IntPtr]$h, [uint32]$p) { return $null }
  static [object] ExStyle([IntPtr]$h) { return $null }`;

  it("reads names of the right real windows (I1 to I7)", { timeout: 120_000 }, async () => {
    const scenes: Record<string, [string, boolean, string?][]> = {
      I1: [["box", true], ["main", false]],
      I1b: [["main", false], ["box", true]],
      I2: [["main", true], ["box", true]],
      I3enabled: [["main", true]],
      I3disabled: [["main", false]],
      I4: [["main", false], ["box", false], ["box2", true]],
      I5: [["mainA", false], ["d", true, "mainA"], ["mainB", true]],
      I5b: [["mainA", false], ["d", true, "mainA"], ["mainC", false], ["box", true]],
      I5c: [["main", false], ["off", false, "main"], ["box", true]],
      I6: [["main", false], ["box", true], ["mainB", true]],
      I7enabled: [["main", true], ["box", true, "main"]],
      I7disabled: [["main", false], ["box", true, "main"]],
    };
    const read: Record<string, string[]> = { I1: ["box"], I1b: ["box"], I2: [], I3enabled: [], I3disabled: [], I4: ["box2"], I5: ["d"], I5b: ["box", "d"], I5c: ["box"], I6: ["box", "mainB"], I7enabled: [], I7disabled: ["box"] };
    const create = Object.entries(scenes).map(([id, forms]) => {
      const lines = forms.map(([name, enabled, owner]) => `$f['${name}'] = New-Object Windows.Forms.Form; $f['${name}'].Text = 't ${name}'; ${owner ? `$f['${name}'].Owner = $f['${owner}']; ` : ""}$null = $f['${name}'].Handle; $f['${name}'].Enabled = $${enabled}`);
      return `$f = @{}\n${lines.join("\n")}\n$out['${id}'] = @(Wins $PID $true)\nforeach ($x in $f.Values) { $x.Dispose() }`;
    });
    const setup = `Add-Type -AssemblyName System.Windows.Forms\n$out = @{}\n${create.join("\n")}\n[Console]::Out.WriteLine((ConvertTo-Json -InputObject $out -Compress -Depth 6))\nexit\nwhile`;
    const shownOnly = " && IsWindowVisible(h)";
    const recheck = " -and [EmcpHelper]::IsWindowVisible($h)";
    for (const check of [shownOnly, recheck]) expect(HELPER_SCRIPT).toContain(check);
    const script = HELPER_SCRIPT.replace(shownOnly, ' && Text(h).StartsWith("t ")').replace(recheck, "").replace("while ($null -ne ($line", () => `${setup} ($null -ne ($line`);
    const got: Record<string, Win[]> = await run(script, startArgs(script));
    for (const [id, forms] of Object.entries(scenes)) {
      const name = (w: Win) => w.text.slice(2);
      const topology = got[id].map((w) => [name(w), w.enabled, got[id].filter((o) => o.hwnd === w.owner).map(name)[0] ?? w.owner]);
      expect(topology.sort(), id).toEqual(forms.map(([n, enabled, owner]) => [n, enabled, owner ?? 0]).sort());
      expect(got[id].filter((w) => w.buttons).map(name).sort(), id).toEqual(read[id]);
      for (const w of got[id]) expect([!!w.children, w.namesTruncated], id).toEqual([!!w.buttons, undefined]);
    }
    expect(got.I1.map((w) => w.text)).toEqual(["t main", "t box"]);
    expect(got.I1b.map((w) => w.text)).toEqual(["t box", "t main"]);
  });

  const win32 = `$ErrorActionPreference = 'SilentlyContinue'
class EmcpHelper {
  static [int] OwnerPid([IntPtr]$h) { if ($h -eq [IntPtr]5) { return 99 }; return 7 }
  static [bool] IsWindowVisible([IntPtr]$h) { $script:now += $script:checkMs; return $h -ne [IntPtr]6 }
  static [bool] $Cut
}
function Rec($hwnd, $enabled, $owner = 0, $text = 'x', $cls = 'Qt', $ownerEnabled = $null) { [ordered]@{ hwnd = $hwnd; cls = $cls; text = $text; enabled = $enabled; owner = $owner; ownerEnabled = $ownerEnabled } }
`;
  const out = "[Console]::Out.WriteLine((ConvertTo-Json -InputObject $r -Compress -Depth 6))";

  it("applies the new rule only to a true enabled value, and reads nothing on a stale handle (I9, I15)", { timeout: 60_000 }, async () => {
    const got = await run(`${win32}${WALK_SCRIPT}${slice("function Names(", "function Sample")}
class StubAe { static [object] FromHandle($h) { $script:calls += "from $h"; return $null } }
$ae = [StubAe]
function Names($el, $type) {}
function Visit($el) {}
$script:calls = @()
$absent = Rec 4 $true; $absent.Remove('enabled')
$recs = @((Rec 1 $null), (Rec 2 1), (Rec 3 'True'), $absent, (Rec 5 $true), (Rec 6 $true), (Rec 5 $true 0 'Opening world'), (Rec 6 $true 0 'Opening world'), (Rec 8 $true), (Rec 7 $true 0 'Opening world'), (Rec 9 $false))
AddNames 7 $recs
$r = @{ calls = $script:calls; wins = $recs }
${out}`);
    expect(got.calls).toEqual(["from 8", "from 7"]);
    for (const w of (got.wins as Win[]).filter((w) => w.hwnd < 7)) expect(["children" in w, "buttons" in w, "namesTruncated" in w], `${w.hwnd}`).toEqual([false, false, false]);
  });

  it("keeps the Win32 and uncapped reads as before, and reads nothing without names (I8, I10)", { timeout: 60_000 }, async () => {
    const got = await run(`$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
class EmcpHelper {
  static [IntPtr[]] Top([uint32]$p) { return [IntPtr[]](1, 2, 3, 4, 5) }
${unreadAppModalFields}
  static [string] Cls([IntPtr]$h) { if ($h -eq [IntPtr]2) { return '#32770' }; return 'Qt' }
  static [string] Text([IntPtr]$h) { return @('', 'main', 'native', 'Opening world', 'Validating x', 'box')[$h.ToInt32()] }
  static [bool] IsHungAppWindow([IntPtr]$h) { return $false }
  static [IntPtr] Owner([IntPtr]$h) { return [IntPtr]::Zero }
  static [bool] $Cut
  static [bool] IsWindowEnabled([IntPtr]$h) { return $h -ne [IntPtr]1 }
  static [int] OwnerPid([IntPtr]$h) { return 7 }
  static [bool] IsWindowVisible([IntPtr]$h) { return $true }
  static [IntPtr[]] Kids([IntPtr]$h) { return [IntPtr[]](20) }
}
${slice("function Names(", "function Sample")}
class StubAe { static [object] FromHandle($h) { return $h } }
$ae = [StubAe]
function Foreign($el) { $el -notin 3,4 }
function Names($el, $type) { $script:calls += "names $el"; 1..201 | ForEach-Object { "n$_" } }
function Bounded($h, $o) { $script:calls += "bounded $h" }
$script:calls = @()
$named = @(Wins 7 $true)
$first = $script:calls
$script:calls = @()
$r = @{ named = $named; calls = $first; plain = @(Wins 7 $false); plainCalls = @($script:calls) }
${out}`);
    expect(got.calls).toEqual(["names 3", "names 3", "names 4", "names 4", "bounded 5"]);
    const [, native, known, validating] = got.named as Win[];
    expect(native.children).toEqual([{ hwnd: 20, cls: "Qt", text: expect.any(String) }]);
    expect(native.buttons).toBeUndefined();
    for (const w of [known, validating]) {
      expect(w.children).toHaveLength(201);
      expect(w.children![200].text).toBe("n201");
      expect(w.buttons![200]).toBe("n201");
      expect(w.namesTruncated).toBeUndefined();
    }
    expect(got.plainCalls).toEqual([]);
    for (const w of got.plain as Win[]) expect([w.text, !!w.children, "buttons" in w, "namesTruncated" in w]).toEqual([w.text, w.text === "native", false, false]);
  });

  it("leaves out the children of a classic box whose child windows were not read", { timeout: 60_000 }, async () => {
    const got = await run(`$ErrorActionPreference = 'SilentlyContinue'
class EmcpHelper {
  static [IntPtr[]] Top([uint32]$p) { return [IntPtr[]](2, 3) }
${unreadAppModalFields}
  static [string] Cls([IntPtr]$h) { return '#32770' }
  static [string] Text([IntPtr]$h) { return 'box' }
  static [bool] IsHungAppWindow([IntPtr]$h) { return $false }
  static [bool] IsWindowVisible([IntPtr]$h) {return $true}
  static [bool]$Cut; static [bool]$OwnerUnread
  static [IntPtr] Owner([IntPtr]$h) {return [IntPtr]::Zero}
  static [bool] IsWindowEnabled([IntPtr]$h) { return $true }
  static [int] OwnerPid([IntPtr]$h) { return 7 }
  static [IntPtr[]] Kids([IntPtr]$h) { if ($h -eq [IntPtr]2) { return [IntPtr[]]@() }; return [IntPtr[]](20) }
}
${slice("function Names(", "function Sample")}
$r = @{ wins = @(Wins 7 $false) }
${out}`);
    const [unread, read] = got.wins as Win[];
    expect("children" in unread).toBe(false);
    expect(read.children).toHaveLength(1);
  });

  it("a bound listing neither enumerates nor reads a child window; unbound is as before", { timeout: 60_000 }, async () => {
    const got = await run(`$ErrorActionPreference = 'SilentlyContinue'
class EmcpHelper {
  static [IntPtr[]] Top([uint32]$p) { return [IntPtr[]](2) }
  static [string] Cls([IntPtr]$h) { $global:calls += @("cls $h"); return '#32770' }
  static [string] Text([IntPtr]$h) { $global:calls += @("text $h"); return 'box' }
${unreadAppModalFields}
  static [bool] IsHungAppWindow([IntPtr]$h) { return $false }
  static [IntPtr] Owner([IntPtr]$h) { return [IntPtr]::Zero }
  static [bool] $Cut
  static [bool] IsWindowEnabled([IntPtr]$h) { return $true }
  static [int] OwnerPid([IntPtr]$h) { return 7 }
  static [bool] IsWindowVisible([IntPtr]$h) { return $true }
  static [IntPtr[]] Kids([IntPtr]$h) { $global:calls += @("kids $h"); return [IntPtr[]](20) }
}
${slice("function Names(", "function Sample")}
$global:calls = @()
$top = @(Wins 7 $true $true)
$topCalls = $global:calls
$global:calls = @()
$plain = @(Wins 7 $false)
$r = @{ top = $top; topCalls = $topCalls; plain = $plain; plainCalls = $global:calls }
${out}`);
    expect(got.topCalls).toEqual(["cls 2"]);
    expect(got.plainCalls).toEqual(["cls 2", "text 2", "kids 2", "cls 20", "text 20"]);
    const record = { hwnd: 2, cls: "#32770", text: "box", visible: true, hung: false, enabled: true, owner: 0, ownerEnabled: null };
    expect(got.top).toEqual([{ ...record, text: "" }]);
    expect(got.plain).toEqual([{ ...record, children: [{ hwnd: 20, cls: "#32770", text: "box" }] }]);
  });

  const boundStub = `$ErrorActionPreference = 'SilentlyContinue'
class EmcpHelper {
  static [hashtable]$s
  static [object] ThreadId([IntPtr]$h, [uint32]$p) { return [EmcpHelper]::s.threadId }
  static [object] ExStyle([IntPtr]$h) { return [EmcpHelper]::s.exStyle }
  static [bool]$Cut
  static [bool]$OwnerUnread
  static [void] Log($what, $h) { [EmcpHelper]::s.log += "$what $h"; if ([EmcpHelper]::s.reuse -ceq $what) { [EmcpHelper]::s.pids[2] = 99 } }
  static [IntPtr[]] Top([uint32]$p) { return [IntPtr[]](2) }
  static [string] Cls([IntPtr]$h) { [EmcpHelper]::Log('cls', $h); if ([EmcpHelper]::s.cutClass) { [EmcpHelper]::Cut = $true }; if ([EmcpHelper]::s.kids -and [int]$h -eq 2) { return '#32770' }; return 'Qt' }
  static [IntPtr[]] Kids([IntPtr]$h) { return [IntPtr[]](4,5,6) }
  static [string] Text([IntPtr]$h) { [EmcpHelper]::Log('text', $h); return 'title' }
  static [bool] IsHungAppWindow([IntPtr]$h) { [EmcpHelper]::Log('hung', $h); return $false }
  static [IntPtr] Owner([IntPtr]$h) { [EmcpHelper]::Log('owner', $h); [EmcpHelper]::OwnerUnread = [EmcpHelper]::s.failOwner; if ([EmcpHelper]::OwnerUnread) { return [IntPtr]::Zero }; return [IntPtr][EmcpHelper]::s.owner }
  static [bool] IsWindowEnabled([IntPtr]$h) { [EmcpHelper]::Log('enabled', $h); if ([EmcpHelper]::s.ownerChanged -and [int]$h -eq 3) { [EmcpHelper]::s.pids[3]=99 }; return $true }
  static [bool] IsWindowVisible([IntPtr]$h) { return $true }
  static [int] OwnerPid([IntPtr]$h) { if ([EmcpHelper]::s.failPid -eq [int]$h) { [EmcpHelper]::Cut = $true; return 0 }; return [EmcpHelper]::s.pids[[int]$h] }
}
function Case($over, $bound=$true) {
  [EmcpHelper]::s = @{ pids = @{ 2 = 7; 3 = 7 }; owner = 3; failPid = -1; failOwner = $false; cutClass = $false; reuse = ''; log = @() }
  foreach ($k in $over.Keys) { [EmcpHelper]::s[$k] = $over[$k] }
  @{ wins = @(Wins 7 $false $bound); log = @([EmcpHelper]::s.log) }
}
`;
  const unread = { hwnd: 2, cls: "", text: "", unread: true };

  it("reads thread and extended style from a stub window, retaining zero and omitting a failed read", async () => {
    const got = await run(`${boundStub}${slice("function Names(", "function Sample")}
$r=@{read=(Case @{threadId=75044;exStyle=0} $false); partial=(Case @{exStyle=0x08200008} $false); unread=(Case @{} $false)}
${out}`);
    expect(got.read.wins[0]).toMatchObject({ threadId: 75044, exStyle: 0 });
    expect(got.partial.wins[0]).toMatchObject({ exStyle: 0x08200008 });
    expect(got.partial.wins[0]).not.toHaveProperty("threadId");
    expect(got.unread.wins[0]).not.toHaveProperty("exStyle");
  });

  it("reads the extended style and owner of a launch window too, and omits a failed read", async () => {
    const got = await run(`${boundStub}${slice("function Names(", "function Sample")}
function LaunchCase($over) { [EmcpHelper]::s = @{ pids = @{ 2 = 7 }; owner = 0; log = @() }; foreach ($k in $over.Keys) { [EmcpHelper]::s[$k] = $over[$k] }; @(Wins 7 $false $false $null 'headless') }
$r=@{tool=@(LaunchCase @{exStyle=0x80}); unread=@(LaunchCase @{}); ownerUnread=@(LaunchCase @{exStyle=0x80; failOwner=$true})}
${out}`);
    expect(got.tool[0]).toMatchObject({ cls: "Qt", text: "title", visible: true, owner: 0, exStyle: 0x80 });
    expect(got.unread[0]).not.toHaveProperty("exStyle");
    expect(got.ownerUnread[0]).not.toHaveProperty("owner");
  });

  it("brackets the listed handle and owner read; only bound mode discards the window for an owner failure", async () => {
    const got = await run(`${boundStub}${slice("function Names(", "function Sample")}
$r=@{bound=(Case @{failOwner=$true});owner=(Case @{failOwner=$true} $false);changed=(Case @{ownerChanged=$true} $false);listed=(Case @{reuse='enabled'} $false)}
${out}`);
    expect(got.bound.wins).toEqual([unread]);
    expect(got.listed.wins).toEqual([unread]);
    for (const v of [got.owner, got.changed]) expect(v.wins).toEqual([{ hwnd: 2, cls: "Qt", text: "title", visible: true, hung: false, enabled: true, owner: null, ownerEnabled: null, ownerUnread: true }]);
  });

  it("reads only owned classic children and discards children that change after reading", async () => {
    const stub = boundStub.replace("[EmcpHelper]::Log('text', $h);", "[EmcpHelper]::Log('text', $h); if ([int]$h -eq 5) { [EmcpHelper]::s.pids[5]=99 };");
    const got = await run(`${stub}${slice("function Names(", "function Sample")}
$r=Case @{kids=$true;pids=@{2=7;3=7;4=99;5=7;6=7}} $false
${out}`);
    expect(got.log).not.toContain("cls 4");
    expect(got.wins[0]).toMatchObject({ children: [{ hwnd: 6, cls: "Qt", text: "title" }], foreignChildren: 2 });
  });

  it("a bound listing marks a window unread when a process read of it or of its owner fails; a cut class is not unread, and no title is read", { timeout: 60_000 }, async () => {
    const got = await run(`${boundStub}${slice("function Names(", "function Sample")}
$r = @{ ok = (Case @{}); window = (Case @{ failPid = 2 }); owner = (Case @{ failPid = 3 }); handle = (Case @{ failOwner = $true }); cut = (Case @{ cutClass = $true }); other = (Case @{ pids = @{ 2 = 7; 3 = 99 } }) }
${out}`);
    const record = { hwnd: 2, cls: "Qt", text: "", visible: true, hung: false, enabled: true, owner: 3, ownerEnabled: true };
    expect(got.ok.wins).toEqual([record]);
    for (const name of ["window", "owner", "handle"]) expect(got[name].wins, name).toEqual([unread]);
    expect(got.window.log).toEqual([]);
    expect(got.cut.wins).toEqual([{ ...record, cut: true }]);
    for (const name of Object.keys(got)) expect(got[name].log, name).not.toContain("text 2");
    expect(got.other.wins).toEqual([{ ...record, ownerEnabled: null }]);
    expect(got.other.log).not.toContain("enabled 3");
  });

  it("a bound listing reads and returns nothing of a handle that another process now has", { timeout: 60_000 }, async () => {
    const got = await run(`${boundStub}${slice("function Names(", "function Sample")}
$r = @{ before = (Case @{ pids = @{ 2 = 99 } }) }
foreach ($at in 'cls', 'hung', 'owner', 'enabled') { $r[$at] = Case @{ reuse = $at; owner = 0 } }
${out}`);
    expect(got.before).toEqual({ wins: [unread], log: [] });
    const reads = ["cls 2", "hung 2", "owner 2", "enabled 2"];
    ["cls", "hung", "owner", "enabled"].forEach((at, i) => {
      expect(got[at].wins, at).toEqual([unread]);
      expect(got[at].log, at).toEqual(reads.slice(0, i + 1));
    });
  });

  it("a bound tree read of a handle that is no longer the process's reads nothing; unbound asks as before", { timeout: 60_000 }, async () => {
    const got = await run(`$ErrorActionPreference = 'SilentlyContinue'
class EmcpHelper {
  static [bool]$Cut
  static [bool] IsWindowVisible([IntPtr]$h) { return $true }
  static [int] OwnerPid([IntPtr]$h) { if ($h -eq [IntPtr]8) { [EmcpHelper]::Cut = $true; return 0 }; return 99 }
}
${slice("function Int(", "function Names(")}${slice("function Still(", "function Bounded(")}${WALK_SCRIPT}${slice("function Target(", "function Caps")}${slice("function Tree(", "function Act(")}
class StubAe { static [object] FromHandle($h) { throw 'provider called' } }
$ae = [StubAe]
function Ask1($hwnd, $more) {
  $a = [pscustomobject](@{ pid = 7; hwnd = $hwnd; maxDepth = 2; maxNodes = 10; budgetMs = 1000 } + $more)
  try { Tree $a } catch { $_.Exception.Message }
}
$r = @((Ask1 5 @{ bound = $true }), (Ask1 8 @{ bound = $true }), (Ask1 5 @{}), (Ask1 5 @{ bound = 1 }))
${out}`);
    const blank = { type: "", name: "", automationId: "", className: "", enabled: false, patterns: [], runtimeId: [], children: [] };
    const nothing = { root: blank, nodes: 1, truncated: true, incomplete: true, foreign: 0 };
    expect(got).toEqual([nothing, nothing, nothing, nothing]);
  });

  const stub = `${win32}${WALK_SCRIPT}${slice("function Names(", "function Wins(")}
function Call($what) { $script:started += $script:now; $script:log += $what; $script:now += $script:step }
function NewClock { $c = [pscustomobject]@{ from = $script:now - $script:age }; $c | Add-Member ScriptProperty ElapsedMilliseconds { $script:now - $this.from }; $c }
function El($id, $type, $name) {
  $c = [pscustomobject]@{ ProcessId=7; type = $type; text = $name }
  $c | Add-Member ScriptProperty ControlType { if ($this.type -ceq 'throw') { throw 'gone' }; @{ ProgrammaticName = "ControlType.$($this.type)" } }
  $c | Add-Member ScriptProperty Name { if ($this.text -ceq 'throw') { throw 'gone' }; $this.text }
  $e = [pscustomobject]@{ id = $id; cur = $c; first = $null; next = $null }
  $e | Add-Member ScriptProperty Current { Call "read $($this.id)"; $this.cur }
  $e
}
function Under($parent, $kids) { $parent.first = $kids[0]; for ($i = 1; $i -lt $kids.Count; $i++) { $kids[$i - 1].next = $kids[$i] }; $parent }
function Flat($n) { Under (El 0 'Window' 'w') @(foreach ($i in 1..$n) { El $i @('Pane', 'Text', 'Button')[$i % 3] "n$i" }) }
$walker = New-Object psobject
$walker | Add-Member ScriptMethod GetFirstChild { param($e) Call 'first'; $e.first }
$walker | Add-Member ScriptMethod GetNextSibling { param($e) Call "next $($e.id)"; if ([object]::ReferenceEquals($e, $script:broken)) { throw 'gone' }; $e.next }
class StubAe { static [hashtable]$roots = @{}; static [object] FromHandle($h) { Call 'from'; if (-not [StubAe]::roots.ContainsKey([int]$h)) { throw 'gone' }; return [StubAe]::roots[[int]$h] } }
$ae = [StubAe]
function Run($roots, $step, $age = 0, $checkMs = 0) {
  $script:now = 0; $script:step = $step; $script:age = $age; $script:checkMs = $checkMs; $script:started = @(); $script:log = @()
  [StubAe]::roots = @{}; foreach ($k in $roots.Keys) { if ($null -ne $roots[$k]) { [StubAe]::roots[$k] = $roots[$k] } }
  $recs = @(foreach ($k in ($roots.Keys | Sort-Object)) { Rec $k $true })
  AddNames 7 ($recs + (Rec 9 $false))
  @{ wins = $recs; started = $script:started; log = $script:log }
}
`;
  const texts = (w: Win) => w.children!.map((c) => c.text);
  it("does not descend into foreign containers in a bounded names walk", async () => {
    const got = await run(`${stub}
$bad=Under (El 1 'Pane' 'other') @((El 2 'Text' 'hidden'))
$bad.cur.ProcessId=99
$r=Run @{1=(Under (El 0 'Window' 'w') @($bad,(El 3 'Text' 'kept')))} 0
${out}`);
    expect(got.wins[0].foreign).toBe(1);
    expect(texts(got.wins[0])).toEqual(["kept"]);
    expect(got.log).not.toContain("read 2");
  });
  const upTo = (n: number, mod: number) => Array.from({ length: n }, (_, i) => i + 1).filter((i) => i % 3 === mod).map((i) => `n${i}`);

  it("stops after 200 descendants, flat or nested, and reads nothing of the next (I12, I14)", { timeout: 120_000 }, async () => {
    const got = await run(`${stub}
function Chain($n) { $root = El 0 'Window' 'w'; $at = $root; foreach ($i in 1..$n) { $k = El $i 'Text' "n$i"; $at.first = $k; $at = $k }; $root }
$r = @{ full = (Run @{ 1 = (Flat 200) } 0); over = (Run @{ 1 = (Flat 201) } 0); deep = (Run @{ 1 = (Chain 200) } 0); deeper = (Run @{ 1 = (Chain 201) } 0)
  four = (Run @{ 1 = (Flat 201); 2 = (Flat 201); 3 = (Flat 201); 4 = (Flat 201) } 1) }
${out}`);
    for (const [name, truncated] of [["full", undefined], ["over", true]] as const) {
      const w: Win = got[name].wins[0];
      expect(texts(w), name).toEqual(upTo(200, 1));
      expect(w.buttons, name).toEqual(upTo(200, 2));
      expect(w.namesTruncated, name).toBe(truncated);
    }
    expect(got.over.log).not.toContain("read 201");
    expect(got.over.log.at(-1)).toBe("next 200");
    expect([texts(got.deep.wins[0]).length, got.deep.wins[0].namesTruncated]).toEqual([200, undefined]);
    expect([texts(got.deeper.wins[0]).length, got.deeper.wins[0].namesTruncated]).toEqual([200, true]);
    expect(got.deeper.log).not.toContain("read 201");
    for (const w of got.four.wins as Win[]) {
      expect(texts(w)).toEqual(upTo(200, 1));
      expect(w.buttons).toEqual(upTo(200, 2));
      expect(w.namesTruncated).toBe(true);
    }
    expect(got.four.started.at(-1)).toBeGreaterThan(2000);
  });

  it("makes no provider call once the budget is spent before the first one, and flags only work left over (I13b, I13c, I13d)", { timeout: 60_000 }, async () => {
    const got = await run(`${stub}
function One { Under (El 0 'Window' 'w') @((El 1 'Text' 't')) }
$r = @{ aged = (Run @{ 1 = (One) } 0 1000); checked = (Run @{ 1 = (One) } 0 0 1000); done = (Run @{ 1 = (One) } 140); read = (Run @{ 1 = (One) } 170); nav = (Run @{ 1 = (One) } 150) }
${out}`);
    for (const name of ["aged", "checked"]) {
      expect(got[name].log, name).toEqual([]);
      expect(got[name].wins[0], name).toMatchObject({ children: [], buttons: [], namesTruncated: true });
    }
    const all = ["from", "read 0", "first", "read 1", "read 1", "read 1", "first", "next 1"];
    expect([got.done.log, got.done.started.at(-1)]).toEqual([all, 980]);
    expect([texts(got.done.wins[0]), got.done.wins[0].namesTruncated]).toEqual([["t"], undefined]);
    for (const [name, calls] of [["read", 6], ["nav", 7]] as const) {
      expect(got[name].log, name).toEqual(all.slice(0, calls));
      expect([texts(got[name].wins[0]), got[name].wins[0].namesTruncated], name).toEqual([["t"], true]);
    }
  });

  it("starts no provider call from 1000 ms on, and keeps what a failed or unreadable walk read (I11, I13, I16)", { timeout: 60_000 }, async () => {
    const got = await run(`${stub}
$slow = Run @{ 1 = (Flat 30) } 100
$mid = Flat 6; $script:broken = $mid.first.next
$unknown = Under (El 3 'throw' 'x') @((El 4 'Text' 'under'))
$odd = Under (El 0 'Window' 'w') @((El 5 'Text' 'throw'), $unknown, (El 6 'Button' 'throw'), (El 7 'Text' 'after'), (El 8 'Button' 'ok'))
$threw = Run @{ 1 = $null; 2 = $mid; 3 = (Flat 2) } 0
$script:broken = $null
$r = @{ slow = $slow; threw = $threw; odd = (Run @{ 1 = $odd } 0) }
${out}`);
    expect(Math.max(...got.slow.started)).toBe(900);
    expect(texts(got.slow.wins[0])).toEqual(["n1"]);
    expect(got.slow.wins[0].buttons).toEqual([]);
    expect(got.slow.wins[0].namesTruncated).toBe(true);
    const [start, mid, next] = got.threw.wins as Win[];
    expect(start).toMatchObject({ children: [], buttons: [], namesTruncated: true });
    expect([texts(mid), mid.buttons, mid.namesTruncated]).toEqual([["n1"], ["n2"], true]);
    expect([texts(next), next.buttons, next.namesTruncated]).toEqual([["n1"], ["n2"], undefined]);
    const w: Win = got.odd.wins[0];
    expect([texts(w), w.buttons, w.namesTruncated]).toEqual([["under", "after"], ["ok"], true]);
  });
});

describe.skipIf(platform.value !== "win32")("exact, complete strings through the production path (P3, P4, P6)", () => {
  const production = (setup: string, edit: (script: string) => string = (s) => s) => {
    let pid = 0;
    const script = edit(HELPER_SCRIPT).replace("while ($null -ne ($line", () => `${setup}\nwhile ($null -ne ($line`);
    const h = createHelper({ spawn: fixtureSpawn(script, (child) => (pid = child.pid!)), isKnownPid: () => true });
    const reply = async (names = false) => {
      await h.foreground();
      return h.windows(pid, names);
    };
    const windows = async (names = false) => ((await reply(names)) as { wins: HelperWin[] }).wins;
    return { pid: () => pid, h, reply, windows };
  };
  const ps = (s: string) => `(-join [char[]]@(${Array.from({ length: s.length }, (_, i) => s.charCodeAt(i)).join(",")}))`;

  const LONE_HIGH = "a\uD800b";
  const LONE_LOW = "a\uDC00b";
  const PLAIN = ["pair \uD83D\uDE00", "replacement \uFFFD", "literal \\u0041 \"q\" \u00E4\u007f\u2028"];

  describe("windows", () => {
    const SETUP = `Add-Type @"
using System; using System.Runtime.InteropServices;
public class T {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct WC { public uint style; public IntPtr proc; public int a, b; public IntPtr inst, icon, cursor, brush; public string menu; public string name; }
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern ushort RegisterClassW(ref WC c);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr CreateWindowExW(uint ex, string cls, string name, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr p);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr GetModuleHandleW(string n);
  [DllImport("kernel32.dll", CharSet = CharSet.Ansi)] public static extern IntPtr GetProcAddress(IntPtr m, string n);
  public static void Reg(string name) { var c = new WC(); c.proc = GetProcAddress(GetModuleHandleW("user32.dll"), "DefWindowProcW"); c.inst = GetModuleHandleW(null); c.name = name; RegisterClassW(ref c); }
  public static IntPtr Make(string cls, string title, IntPtr parent) { return CreateWindowExW(0, cls, title, parent == IntPtr.Zero ? 0u : 0x40000000u, 0, 0, 10, 10, parent, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero); }
}
"@
[T]::Reg('EmcpT')
function Make($title, $cls = 'EmcpT', $parent = [IntPtr]::Zero) { [T]::Make($cls, $title, $parent) }
`;
    const shown = (s: string) => s.replace(" && IsWindowVisible(h)", "").replace(" -and [EmcpHelper]::IsWindowVisible($h)", "");

    it("P3: titles and classes arrive code unit for code unit; a lone surrogate leaves the window unread", { timeout: 60_000 }, async () => {
      const titles = [LONE_HIGH, LONE_LOW, ...PLAIN];
      const classes = ["Emcp\uD800", "Emcp\uDC00", "Emcp\uD83D\uDE00", "Emcp\uFFFD", "Emcp\\u0041"];
      const p = production(
        `${SETUP}${titles.map((t) => `$null = Make ${ps(t)}`).join("\n")}\n${classes.map((c, i) => `[T]::Reg(${ps(c)}); $null = Make 'class ${i}' ${ps(c)}`).join("\n")}`,
        shown
      );
      const wins = await p.windows();
      for (const t of titles) {
        const w = wins.find((x) => x.text === t);
        expect(w, JSON.stringify(t)).toMatchObject({ cls: "EmcpT" });
        expect(w!.cut).toBeUndefined();
        expect(windowFault(w!), JSON.stringify(t)).toBe(t.isWellFormed() ? undefined : "not well-formed text in a Window node");
      }
      for (const [i, c] of classes.entries()) {
        const w = wins.find((x) => x.text === `class ${i}`)!;
        expect(w.cls, JSON.stringify(c)).toBe(c);
        expect(windowFault(w), JSON.stringify(c)).toBe(c.isWellFormed() ? undefined : "not well-formed text in a Window node");
      }
    });

    it("P4 (a), (d): long titles are read completely, titles differing in one unit stay distinct, and the body hash ignores the title", { timeout: 60_000 }, async () => {
      const p = production(
        `${SETUP}$null = Make ('x' * 4096 + 'a' * 904)
$null = Make ('x' * 4096 + 'b' * 904)
$null = Make ('y' * 299 + 'a')
$null = Make ('y' * 299 + 'b')
$null = Make ('z' * 256) 'EmcpT'
$d = Make 'box' '#32770'
$null = Make ('s' * 5000 + [char]0xD800) 'Static' $d`,
        shown
      );
      const wins = await p.windows();
      const titles = wins.map((w) => w.text);
      const a = "x".repeat(4096) + "a".repeat(904);
      const b = "x".repeat(4096) + "b".repeat(904);
      expect(titles).toEqual(expect.arrayContaining([a, b, "y".repeat(299) + "a", "y".repeat(299) + "b"]));
      expect(wins.every((w) => !w.cut)).toBe(true);
      expect(wins.find((w) => w.text === "box")!.children).toEqual([expect.objectContaining({ cls: "Static", text: "s".repeat(5000) + "\uD800" })]);

      const ui = (name: string, title: string) => ({ type: "Window", name: title, automationId: "", className: "", enabled: true, patterns: [], runtimeId: [], children: [{ type: "Button", name, automationId: "", className: "", enabled: true, patterns: [], runtimeId: [], children: [] }] });
      const facts = (title: string): DialogFacts => {
        const w = wins.find((x) => x.text === title)!;
        const read = readTree(ui("OK", w.text), false, w);
        return { process: "workbench", windowClass: w.cls, title: w.text, text: "", buttons: ["OK"], structure: read.structure };
      };
      const hash = (title: string) => (facts(title).structure as { bodyHash: string }).bodyHash;
      expect(hash(a)).toBe(hash(b));
      const policy = (title: string) =>
        loadPolicy(HERE, { ENFUSION_DIALOG_POLICY: "p" }, () => Buffer.from(JSON.stringify({ version: 2, entries: [{ id: "mine", windowClass: "EmcpT", title, bodyHash: hash(title), buttons: ["OK"], button: "OK" }] })), () => 100);
      expect(policy(a).bad).toContain("title");
      const one = "y".repeat(299) + "a";
      const other = "y".repeat(299) + "b";
      const ctx = { policy: policy(one), roots: () => ({ ok: true as const }) };
      expect(judge(facts(one), ctx).match).toBe("entry mine (OK)");
      expect(judge(facts(other), ctx).match).toBe("none (no entry)");
    });

    const lengthAs = (body: string) => (s: string) =>
      shown(s).replace("[D(U,CharSet=W,SetLastError=true)] static extern int GetWindowTextLength(H h);", () => body);
    const GROWN = `${SETUP}$d = Make 'a title longer than the query said' '#32770'
$null = Make 'a node name longer than the query said' 'Static' $d`;

    it("P4 (b), (c): a read that fills a buffer sized from the length is retried once, then cut", { timeout: 60_000 }, async () => {
      const always = production(GROWN, lengthAs("public static int GetWindowTextLength(IntPtr h) { return 3; }"));
      const box = (await always.windows()).find((w) => w.cls === "#32770")!;
      expect(box.cut).toBe(true);
      expect(box.children![0].cut).toBe(true);
      expect(windowFault(box)).toBe("text may be cut in a Window node");
      expect(readWindow({ ...box, cut: undefined, text: "t" }, "busy").structure).toEqual({ known: false, why: "text may be cut in a Static node", suspect: true });

      const once = production(GROWN, lengthAs("static HashSet<IntPtr> seen = new HashSet<IntPtr>(); public static int GetWindowTextLength(IntPtr h) { return seen.Add(h) ? 3 : 200; }"));
      const read = (await once.windows()).find((w) => w.cls === "#32770")!;
      expect(read).toMatchObject({ text: "a title longer than the query said", children: [{ cls: "Static", text: "a node name longer than the query said" }] });
      expect(read.cut).toBeUndefined();
      expect(read.children![0].cut).toBeUndefined();
    });

    const NATIVE = `${SETUP}$d = Make 'box' '#32770'
$empty = Make '' 'Static' $d
$null = Make '' '#32770'
$main = Make 'main'
$owned = [T]::CreateWindowExW(0, '#32770', 'owned', [uint32]2147483648, 0, 0, 10, 10, $main, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero)
`;
    const failing = (name: string, decl: string, extern: string, params: string, call: string) => (s: string) => {
      expect(s).toContain(decl);
      return shown(s).replace(decl, () => `[D(U,CharSet=W,EntryPoint="${name}",SetLastError=${decl.includes("SetLastError")})] static extern ${extern} Real(${params}); public static List<H> Gone=new List<H>(); static ${extern} ${/(\w+)\(H /.exec(decl)![1]}(${params}){return Real(${call});}`);
    };
    const GONE = "Gone.Contains(h)?(H)1:h";
    const CLASS = failing("GetClassNameW", "[D(U,CharSet=W)] static extern int GetClassName(H h,StringBuilder s,int n);", "int", "H h,StringBuilder s,int n", `${GONE},s,n`);
    const LENGTH = failing("GetWindowTextLengthW", "[D(U,CharSet=W,SetLastError=true)] static extern int GetWindowTextLength(H h);", "int", "H h", GONE);
    const TEXT = failing("GetWindowTextW", "[D(U,CharSet=W,SetLastError=true)] static extern int GetWindowText(H h,StringBuilder s,int n);", "int", "H h,StringBuilder s,int n", `${GONE},s,n`);
    const OWNER = failing("GetWindow", "[D(U,SetLastError=true)] static extern H GetWindow(H h,uint c);", "H", "H h,uint c", `${GONE},c`);
    const PID = failing("GetWindowThreadProcessId", "[D(U)] static extern uint GetWindowThreadProcessId(H h,out uint p);", "uint", "H h,out uint p", `${GONE},out p`);
    const gone = (...handles: string[]) => handles.map((h) => `[EmcpHelper]::Gone.Add(${h})`).join("\n");

    const decoded = (w: HelperWin, title = "box", cls = "#32770") => {
      const node = (type: string, name: string, children: object[] = []) => ({ type, name, automationId: "", className: "", enabled: true, patterns: [], runtimeId: [], children });
      const tree = readTree(node("Window", title, [node("Button", "OK")]) as unknown as UiNode, false, w).structure;
      const clean = readTree(node("Window", title, [node("Button", "OK")]) as unknown as UiNode, false, { text: title, cls, children: [] }).structure as { bodyHash: string };
      const policy = loadPolicy(HERE, { ENFUSION_DIALOG_POLICY: "p" }, () => Buffer.from(JSON.stringify({ version: 2, entries: [{ id: "mine", windowClass: cls, title, bodyHash: clean.bodyHash, buttons: ["OK"], button: "OK" }] })), () => 100);
      const judged = judge({ process: "workbench", windowClass: w.cls, title: w.text, text: "", buttons: ["OK"], structure: tree }, { policy, roots: () => ({ ok: true as const }) });
      return { ...judged, tree, fallback: readWindow(w, "busy").structure };
    };
    const unread = (w: HelperWin, why: string) => {
      const got = decoded(w);
      expect(got.tree, why).toEqual({ known: false, why, suspect: true });
      expect(got.fallback, why).toEqual({ known: false, why, suspect: true });
      expect(got.match, why).toBe(`none (structure unknown: ${why})`);
      expect(got.verdicts, why).toEqual(["denied"]);
    };
    const box = (wins: HelperWin[]) => wins.find((w) => w.text === "box")!;

    it("Rule G: real empty titles and a window without an owner are no fault", { timeout: 60_000 }, async () => {
      const wins = await production(NATIVE, shown).windows();
      expect(wins.filter((w) => w.cut)).toEqual([]);
      expect(box(wins).children).toEqual([expect.objectContaining({ cls: "Static", text: "" })]);
      expect(wins.some((w) => w.cls === "#32770" && w.text === "")).toBe(true);
      expect(wins.find((w) => w.text === "owned")!.owner).toBeGreaterThan(0);
      expect(decoded(box(wins)).match).toBe("entry mine (OK)");
    });

    it("Rule G: a failed GetClassName marks the child or the window", { timeout: 60_000 }, async () => {
      const child = box(await production(`${NATIVE}${gone("$empty")}`, CLASS).windows());
      expect(child.cut).toBeUndefined();
      expect(child.children).toEqual([expect.objectContaining({ cls: "", cut: true })]);
      unread(child, "text may be cut in a (no type) node");
      const own = box(await production(`${NATIVE}${gone("$d")}`, CLASS).windows());
      expect(own).toMatchObject({ cls: "", cut: true });
      unread(own, "text may be cut in a Window node");
    });

    it.each([
      ["GetWindowTextLength", LENGTH],
      ["GetWindowText", TEXT],
    ])("Rule G: a failed %s is a fault, not an empty title", { timeout: 60_000 }, async (_name, edit) => {
      const child = box(await production(`${NATIVE}${gone("$empty")}`, edit).windows());
      expect(child.children).toEqual([expect.objectContaining({ cls: "Static", cut: true })]);
      unread(child, "text may be cut in a Static node");
      const wins = await production(`${NATIVE}${gone("$d")}`, edit).windows();
      const own = wins.find((w) => w.hwnd !== 0 && w.cls === "#32770" && w.cut)!;
      expect(windowFault(own)).toBe("text may be cut in a Window node");
    });

    it("Rule G: a failed owner read, or a failed read of the owner's process, marks the window", { timeout: 60_000 }, async () => {
      const own = box(await production(`${NATIVE}${gone("$d")}`, OWNER).windows());
      expect(own).toMatchObject({ owner: null, ownerUnread: true });
      unread(own, "the window's owner window could not be read");
      const owned = (await production(`${NATIVE}[EmcpHelper]::All.Add($owned)\n${gone("$main")}`, (s) => listed(PID(s))).windows()).find((w) => w.text === "owned")!;
      expect(owned).toMatchObject({ ownerEnabled: null, ownerUnread: true });
    });

    it("Rule G: a classic box whose child windows were not read is unread, on the tree path and the fallback", { timeout: 60_000 }, async () => {
      const decl = "[D(U)] static extern bool EnumChildWindows(H p,P f,H l);";
      const got = box(await production(NATIVE, (s) => {
        expect(s).toContain(decl);
        return shown(s).replace(decl, "static bool EnumChildWindows(H p,P f,H l){return false;}");
      }).windows());
      expect(got).not.toHaveProperty("children");
      unread(got, "child windows not read in a Window node");
    });

    it("Rule G: a failed window enumeration is unavailable, not an empty list", { timeout: 60_000 }, async () => {
      const decl = '[DllImport("user32.dll", SetLastError = true)] public static extern bool EnumWindows(P f, IntPtr l);';
      const got = await production(NATIVE, (s) => {
        expect(s).toContain(decl);
        return s.replace(decl, "static bool EnumWindows(P f,H l){return false;}");
      }).reply();
      expect(got).toEqual({ unavailable: expect.stringContaining("the window list could not be read") });
    });

    const listed = (s: string) => {
      const decl = '[DllImport("user32.dll", SetLastError = true)] public static extern bool EnumWindows(P f, IntPtr l);';
      expect(s).toContain(decl);
      return shown(s).replace(decl, "public static List<H> All=new List<H>(); static bool EnumWindows(P f,H l){foreach(H h in All)f(h,l);return true;}");
    };

    it("G3: an enumerated window whose process cannot be read makes the enumeration unavailable, in the middle or last", { timeout: 90_000 }, async () => {
      const three = `${SETUP}$a = Make 'a'; $b = Make 'b'; $c = Make 'c'
foreach ($w in $a, $b, $c) { [EmcpHelper]::All.Add($w) }
`;
      const edit = (s: string) => listed(PID(s));
      expect((await production(three, edit).windows()).map((w) => w.text)).toEqual(["a", "b", "c"]);
      for (const failed of ["$b", "$c"]) expect(await production(`${three}${gone(failed)}`, edit).reply(), failed).toEqual({ unavailable: expect.stringContaining("the window list could not be read") });
    });

    const NAMED = (from: string) => `${SETUP}class StubAe { static [object]$ControlTypeProperty; static [object] FromHandle($h) { ${from} } }
$ae = [StubAe]
[StubAe]::ControlTypeProperty = [Windows.Automation.AutomationElement]::ControlTypeProperty
$null = Make 'Opening world'
`;

    it("Rule G: a failed UI Automation read of a known dialog marks the window", { timeout: 60_000 }, async () => {
      const w = (await production(NAMED("throw 'gone'"), shown).windows(true)).find((x) => x.text === "Opening world")!;
      expect(w.namesTruncated).toBe(true);
      expect(windowFault(w)).toBe("text may be cut in a Window node");
    });

    const FOUND = (texts: string, buttons: string) => `$r = [pscustomobject]@{ Current=@{ProcessId=$global:PID}; n = 0 }; $r | Add-Member ScriptMethod FindAll { $this.n++; if ($this.n -eq 1) { ${texts} } else { ${buttons} } }; return $r`;
    const opening = async (from: string) => (await production(NAMED(from), shown).windows(true)).find((x) => x.text === "Opening world")!;

    it("G2: an empty collection is readable", { timeout: 60_000 }, async () => {
      const w = await opening(FOUND("return ,@()", "return ,@()"));
      expect(w).toMatchObject({ children: [], buttons: [] });
      expect(w.cut).toBeUndefined();
      expect(decoded(w, "Opening world", "EmcpT")).toMatchObject({ match: "entry mine (OK)", verdicts: ["allowed"] });
    });

    it.each([
      ["a null text collection", FOUND("return $null", "return ,@()"), "text may be cut in a Window node"],
      ["a null button collection", FOUND("return ,@()", "return $null"), "text may be cut in a Window node"],
      ["no window element", "return $null", "text may be cut in a Window node"],
      ["a null text element", FOUND("return ,@($null)", "return ,@()"), "text may be cut in a Window node"],
      ["a null button element", FOUND("return ,@()", "return ,@($null)"), "text may be cut in a Window node"],
    ])("G2: %s is a fault and the dialog is unread", { timeout: 60_000 }, async (_name, from, why) => {
      const got = decoded(await opening(from), "Opening world", "EmcpT");
      expect(got.tree).toEqual({ known: false, why, suspect: true });
      expect(got.fallback).toEqual({ known: false, why, suspect: true });
      expect(got.match).toBe(`none (structure unknown: ${why})`);
      expect(got.verdicts).toEqual(["denied"]);
    });

    it("Rule G: one name that reads as null is sent as null, not dropped", { timeout: 60_000 }, async () => {
      const from = `$e = [pscustomobject]@{ Current = [pscustomobject]@{ProcessId=$global:PID} }; $e.Current | Add-Member ScriptProperty Name { throw 'gone' }
$r = [pscustomobject]@{ Current=@{ProcessId=$global:PID}; found = $e }; $r | Add-Member ScriptMethod FindAll { ,@($this.found) }; return $r`;
      const w = (await production(NAMED(from), shown).windows(true)).find((x) => x.text === "Opening world")!;
      expect(w.children).toEqual([{ hwnd: 0, cls: "Text", text: null }]);
      expect(w.buttons).toEqual([null]);
      expect(windowFault(w)).toBe("missing text in a Text node");
    });

    const BOXED = (type: string, name: string, from = "return [StubAe]::Root") => `${SETUP}Add-Type -Name D -Namespace U -MemberDefinition '[DllImport("user32.dll")] public static extern bool EnableWindow(IntPtr h, bool e);'
$main = Make 'main'; [void][U.D]::EnableWindow($main, $false)
$box = Make 'box'
$e = [pscustomobject]@{ Current = [pscustomobject]@{ ProcessId=$PID; ControlType = [pscustomobject]@{ ProgrammaticName = ${type} }; Name = ${name} }; first = $null; next = $null }
class StubAe { static [object]$Root; static [object] FromHandle($h) { ${from} } }
[StubAe]::Root = [pscustomobject]@{ Current=@{ProcessId=$PID}; first = $e; next = $null }
$ae = [StubAe]
$walker = New-Object psobject
$walker | Add-Member ScriptMethod GetFirstChild { param($p) $p.first }
$walker | Add-Member ScriptMethod GetNextSibling { param($p) $p.next }
`;
    const boxed = async (setup: string, edit: (s: string) => string = shown) => box(await production(setup, edit).windows(true));
    const BUTTON = "'ControlType.Button'";

    it("Rule G: a complete bounded walk is no fault", { timeout: 60_000 }, async () => {
      const w = await boxed(BOXED(BUTTON, "'OK'"));
      expect([w.buttons, w.cut, w.namesTruncated]).toEqual([["OK"], undefined, undefined]);
      expect(decoded(w, "box", "EmcpT").match).toBe("entry mine (OK)");
    });

    it.each([
      ["a null control type", BOXED("$null", "'OK'")],
      ["a null name", BOXED(BUTTON, "$null")],
      ["no window element", BOXED(BUTTON, "'OK'", "return $null")],
    ])("Rule G: %s in the bounded walk leaves the dialog unread", { timeout: 60_000 }, async (_what, setup) => {
      const w = await boxed(setup);
      expect(w.namesTruncated).toBe(true);
      const why = "text may be cut in a Window node";
      const got = decoded(w, "box", "EmcpT");
      expect(got.tree).toEqual({ known: false, why, suspect: true });
      expect(got.fallback).toEqual({ known: false, why, suspect: true });
      expect([got.match, got.verdicts]).toEqual([`none (structure unknown: ${why})`, ["denied"]]);
    });

    it("Rule G: a failed process id read before the bounded walk marks the window", { timeout: 60_000 }, async () => {
      const w = (await production(`${BOXED(BUTTON, "'OK'")}function NewClock { [EmcpHelper]::Gone.Add($box); [Diagnostics.Stopwatch]::StartNew() }`, PID).windows(true)).find((w) => w.unread)!;
      expect(w).toEqual({ hwnd: expect.any(Number), text: "", cls: "", unread: true });
    });

    it("Rule G: a failed process id read before the names read of a known dialog marks the window", { timeout: 60_000 }, async () => {
      const setup = `${SETUP}$a = Make 'Opening world'; $b = Make 'Opening world'
class StubAe { static [object]$Both; static [object]$Gone; static [object] FromHandle($h) { foreach ($w in [StubAe]::Both) { [StubAe]::Gone.Add($w) }; return $null } }
[StubAe]::Both = @($a, $b); [StubAe]::Gone = [EmcpHelper]::Gone
$ae = [StubAe]
`;
      const wins = (await production(setup, PID).windows(true)).filter((w) => w.unread);
      expect(wins.map((w) => w.unread)).toEqual([true, true]);
    });
  });

  describe("tree", () => {
    const STUB = `class StubAe { static [object]$Root; static [object] FromHandle($h) { return [StubAe]::Root } }
$ae = [StubAe]
function Held { $true }
function El($type, $name, $kids) {
  $e = [pscustomobject]@{ Current = [pscustomobject]@{ ProcessId=$PID; ControlType = [pscustomobject]@{ ProgrammaticName = "ControlType.$type" }; Name = $name; AutomationId = ''; ClassName = ''; IsEnabled = $true }; kids = @($kids | Where-Object { $_ }); next = $null }
  $e | Add-Member ScriptMethod GetSupportedPatterns { ,@() }
  $e | Add-Member ScriptMethod GetRuntimeId { 1 }
  for ($i = 1; $i -lt $e.kids.Count; $i++) { $e.kids[$i - 1].next = $e.kids[$i] }
  $e
}
$walker = New-Object psobject
$walker | Add-Member ScriptMethod GetFirstChild { param($e) if ($e.kids.Count) { $e.kids[0] } }
$walker | Add-Member ScriptMethod GetNextSibling { param($e) $e.next }
`;
    const treeOf = async (build: string) => {
      const p=production(`${STUB}${build}`); await p.h.foreground();
      const r = await p.h.tree(p.pid(), 1, 12, 500, ["powershell.exe"]);
      expect(r).not.toHaveProperty("unavailable");
      return r as { root: UiNode; truncated: boolean };
    };
    const WIN = (text: string) => ({ text, cls: "Qt683QWindowIcon" });

    it("P3: node names, title bar names and the root name arrive code unit for code unit; a lone surrogate is unread", { timeout: 90_000 }, async () => {
      for (const odd of [LONE_HIGH, LONE_LOW]) {
        for (const [where, build, type] of [
          ["a node name", `[StubAe]::Root = El 'Window' 'T' @((El 'Button' ${ps(odd)}))`, "Button"],
          ["a title bar node", `[StubAe]::Root = El 'Window' 'T' @((El 'TitleBar' '' @((El 'MenuItem' ${ps(odd)}))), (El 'Button' 'OK'))`, "MenuItem"],
          ["the window title", `[StubAe]::Root = El 'Window' ${ps(odd)} @((El 'Button' 'OK'))`, "Window"],
        ]) {
          const t = await treeOf(build);
          const title = where === "the window title" ? odd : "T";
          expect(t.root.name, where).toBe(title);
          expect(readTree(t.root, t.truncated, WIN(title)).structure, `${where} ${JSON.stringify(odd)}`).toEqual({ known: false, why: `not well-formed text in a ${type} node`, suspect: true });
        }
      }
      const names = [...PLAIN, "one \u00E4", "one \u00E5"];
      const t = await treeOf(`[StubAe]::Root = El 'Window' ${ps(PLAIN[1])} @(${names.map((n) => `(El 'Text' ${ps(n)})`).join(", ")})`);
      expect(t.root.children.map((c) => c.name)).toEqual(names);
      const read = readTree(t.root, t.truncated, WIN(PLAIN[1]));
      expect(read.structure.known).toBe(true);
      const hashes = names.map((n) => hashBody([{ depth: 0, type: "Text", name: n }]));
      expect(new Set(hashes).size).toBe(names.length);
    });

    it("Rule G: a control type or name that cannot be read is null, never empty text, and the dialog is unread", { timeout: 90_000 }, async () => {
      for (const [property, type] of [
        ["ControlType", "(no type)"],
        ["Name", "Text"],
      ]) {
        const t = await treeOf(`$bad = El 'Text' 'x'
$bad.Current | Add-Member ScriptProperty ${property} { throw 'gone' } -Force
[StubAe]::Root = El 'Window' 'T' @($bad, (El 'Button' 'OK'))`);
        expect(t.root.children[0][property === "Name" ? "name" : "type"], property).toBeNull();
        const read = readTree(t.root, t.truncated, WIN("T"));
        expect(read.structure, property).toEqual({ known: false, why: `missing text in a ${type} node`, suspect: true });
        const judged = judge({ process: "workbench", windowClass: WIN("T").cls, title: "T", text: "", buttons: ["OK"], structure: read.structure }, { policy: loadPolicy(HERE, {}, () => Buffer.from(""), () => 0), roots: () => ({ ok: true as const }) });
        expect(judged.match, property).toBe(`none (structure unknown: missing text in a ${type} node)`);
      }
    });

    it("G1: every node read that gives null is a fault, never an allowed button", { timeout: 90_000 }, async () => {
      const method = (name: string, body: string) => `$bad | Add-Member ScriptMethod ${name} { ${body} } -Force`;
      const getter = (name: string) => `$bad.Current | Add-Member ScriptProperty ${name} { throw 'gone' } -Force`;
      const badName = "$i = [pscustomobject]@{}; $i | Add-Member ScriptProperty ProgrammaticName { throw 'gone' }";
      const faults = [
        method("GetRuntimeId", "$null"),
        method("GetRuntimeId", ""),
        method("GetRuntimeId", ",@($null)"),
        method("GetSupportedPatterns", "$null"),
        method("GetSupportedPatterns", ",@($null)"),
        method("GetSupportedPatterns", `${badName}; ,@($i)`),
        method("GetSupportedPatterns", `${badName}; ,@([pscustomobject]@{ ProgrammaticName = 'InvokePatternIdentifiers.Pattern' }, $i)`),
        ...["ControlType", "Name", "AutomationId", "ClassName", "IsEnabled"].map(getter),
        "$bad.Current = $null",
      ];
      const valid = ["", method("GetSupportedPatterns", ",@([pscustomobject]@{ ProgrammaticName = 'InvokePatternIdentifiers.Pattern' })")];
      const cases = [...valid.map((c) => ["$ok", c]), ...faults.flatMap((c) => [["$ok", c], ["$root", c]])];
      const p = production(`${STUB}function Target($a) { [IntPtr][long]$a.hwnd }
class Roots { static [object[]]$all; static [object] FromHandle($h) { return [Roots]::all[[int]$h - 1] } }
$ae = [Roots]
[Roots]::all = @(
${cases.map(([target, code]) => `$(
$ok = El 'Button' 'OK'; $root = El 'Window' 'T' @($ok); $bad = ${target}
${code}
$root)`).join("\n")}
)
`);
      await p.h.foreground();
      const replies: { root: UiNode; truncated: boolean; foreign?: number }[] = [];
      for (let i = 0; i < cases.length; i++) {
        const r = await p.h.tree(p.pid(), i + 1, 12, 500, ["powershell.exe"]);
        expect(r, `${cases[i]}`).not.toHaveProperty("unavailable");
        replies.push(r as { root: UiNode; truncated: boolean });
      }
      const clean = readTree(replies[0].root, false, WIN("T")).structure as { bodyHash: string };
      const policy = loadPolicy(HERE, { ENFUSION_DIALOG_POLICY: "p" }, () => Buffer.from(JSON.stringify({ version: 2, entries: [{ id: "mine", windowClass: WIN("T").cls, title: "T", bodyHash: clean.bodyHash, buttons: ["OK"], button: "OK" }] })), () => 100);
      for (const [i, r] of replies.entries()) {
        const { structure } = readTree(r.root, r.truncated, WIN("T"), r.foreign);
        const got = judge({ process: "workbench", windowClass: WIN("T").cls, title: "T", text: "", buttons: ["OK"], structure }, { policy, roots: () => ({ ok: true as const }) });
        const what = `${cases[i]}`;
        if (i < valid.length) expect(got, what).toMatchObject({ match: "entry mine (OK)", verdicts: ["allowed"] });
        else {
          expect(got.match, what).toMatch(/^none \(structure unknown: /);
          expect(got.verdicts, what).toEqual(["denied"]);
        }
      }
    });

    it("P6: each CheckBox state is read; a missing pattern, a failing read or a null state is unread", { timeout: 60_000 }, async () => {
      const t = await treeOf(`function Box($name, $state) {
  $e = El 'CheckBox' $name
  if ($state -ne 'nopattern') {
    $c = New-Object psobject
    if ($state -eq 'throws') { $c | Add-Member ScriptProperty ToggleState { throw 'gone' } } else { $c | Add-Member NoteProperty ToggleState $(if ($state -eq 'null') { $null } else { $state }) }
    $e | Add-Member NoteProperty pattern ([pscustomobject]@{ Current = $c })
  }
  $e | Add-Member ScriptMethod GetCurrentPattern { if (-not $this.pattern) { throw 'no pattern' }; $this.pattern }
  $e
}
[StubAe]::Root = El 'Window' 'T' @((Box 'a' 'Off'), (Box 'b' 'On'), (Box 'c' 'Indeterminate'), (Box 'd' 'nopattern'), (Box 'e' 'throws'), (Box 'f' 'null'), (El 'Button' 'OK'))`);
      expect(t.root.children.map((c) => c.toggle)).toEqual(["off", "on", "indeterminate", "unread", "unread", "unread", undefined]);
      expect(t.truncated).toBe(false);
    });
  });
});

describe.skipIf(platform.value !== "win32")("a read bound to one process instance", () => {
  const GONE = { ok: false, error: "refused: the process with that PID is not the one that was checked (it exited, was replaced or could not be read)" };

  const stubbed = async (born: string) => {
    const stub = `$script:reads = 0
function Born($p) { ${born} }
function Wins($wb, $names) { $script:reads++ }
function Tree($a) { $script:reads++; @{ reads = $script:reads } }
while`;
    const script = HELPER_SCRIPT.replace("while ($null -ne ($line", () => `${stub} ($null -ne ($line`);
    return raw(script, startArgs(script));
  };
  const ask = (h: ReturnType<typeof raw>, verb: "windows" | "tree", created?: number) =>
    h.ask({ id: 1, verb, args: { pid: process.pid, images: ["node.exe"], names: false, hwnd: 1, ...(created === undefined ? {} : { created }) } });

  it("P-1: another creation time or a failed read refuses windows and tree before any read; P-2: the same one reads", { timeout: 90_000 }, async () => {
    for (const born of ["2000", "throw 'no read'"]) {
      const h = await stubbed(born);
      try {
        for (const verb of ["windows", "tree"] as const) expect(await ask(h, verb, 1000), `${born} ${verb}`).toEqual({ id: 1, ...GONE });
        expect(await ask(h, "tree")).toEqual(born.startsWith("throw") ? { id: 1, ...GONE } : { id: 1, ok: true, result: { reads: 1 } });
      } finally {
        h.child.kill();
      }
    }
    const h = await stubbed("1000");
    try {
      expect(await ask(h, "windows", 1000)).toMatchObject({ ok: true });
      expect(await ask(h, "tree", 1000)).toEqual({ id: 1, ok: true, result: { reads: 2 } });
    } finally {
      h.child.kill();
    }
  });

  it("agrees with the creation time the ownership check reads, and refuses an exited process, by the real reads", { timeout: 90_000 }, async () => {
    const created = (await processInfoAsync(process.pid))!.created;
    const other = realSpawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore", windowsHide: true });
    const script = HELPER_SCRIPT.replace("while ($null -ne ($line", () => `$hold = [Diagnostics.Process]::GetProcessById(${other.pid}); $null = $hold.Handle\nwhile ($null -ne ($line`);
    const h = raw(script, startArgs(script));
    try {
      const windows = (pid: number, at: number) => h.ask({ id: 1, verb: "windows", args: { pid, names: false, created: at } });
      expect(await windows(process.pid, created)).toEqual({ id: 1, ok: true, result: { wins: [] } });
      expect(await windows(process.pid, created + 1)).toEqual({ id: 1, ...GONE });
      const its = (await processInfoAsync(other.pid!))!.created;
      expect(await windows(other.pid!, its)).toMatchObject({ ok: true });
      const ended = new Promise((done) => other.on("exit", done));
      other.kill();
      await ended;
      expect(await windows(other.pid!, its)).toEqual({ id: 1, ...GONE });
    } finally {
      other.kill();
      h.child.kill();
    }
  });

  it("the windows verb passes bound to Wins only when the request asks, and takes only a boolean", { timeout: 60_000 }, async () => {
    const script = HELPER_SCRIPT.replace("while ($null -ne ($line", () => "function Wins($wb, $names, $bound) { @{ top = $bound } }\nwhile ($null -ne ($line");
    const h = raw(script, await startArgs(script));
    try {
      const ask = (more: object) => h.ask({ id: 1, verb: "windows", args: { pid: process.pid, names: false, ...more } });
      expect(await ask({})).toEqual({ id: 1, ok: true, result: { wins: [{ top: false }] } });
      expect(await ask({ bound: true })).toEqual({ id: 1, ok: true, result: { wins: [{ top: true }] } });
      expect(await ask({ bound: 1 })).toEqual({ id: 1, ok: false, error: "bound must be true or false" });
    } finally {
      h.child.kill();
    }
  });

  it("writes bound only for a bound listing or tree read; without it the request lines are as before", async () => {
    const f = fake(() => ({}));
    const h = createHelper({ spawn: f.spawn, isKnownPid: () => true });
    await h.windows(7, false, 1000, true);
    await h.windows(7, false, 1000);
    await h.windows(7, false, 1000, false);
    await h.tree(7, 2, 1, 1, undefined, 1000);
    const off = { pid: 7, names: false, created: 1000 };
    expect(f.requests.slice(0, 3).map((r) => r.args)).toEqual([{ ...off, bound: true }, off, off]);
    const trees = f.requests.slice(3).map((r) => JSON.stringify({ ...r.args, budgetMs: 0 }));
    const plain = JSON.stringify({ pid: 7, hwnd: 2, maxDepth: 1, maxNodes: 1, created: 1000, budgetMs: 0, images: KNOWN_IMAGES });
    expect(trees).toEqual([plain]);
  });

  it("writes the creation time of windows and tree only when the caller gives one", async () => {
    const f = fake(() => ({}));
    const h = createHelper({ spawn: f.spawn, isKnownPid: () => true });
    await h.windows(7, false, 1000);
    await h.tree(7, 2, 1, 1, undefined, 1000);
    await h.windows(7);
    await h.tree(7, 2);
    expect(f.requests.map((r) => r.args.created)).toEqual([1000, 1000, undefined, undefined]);
    expect("created" in f.requests[2].args || "created" in f.requests[3].args).toBe(false);
    expect(await h.windows(7, false, -1)).toEqual({ unavailable: "windows was not sent: its arguments are not valid" });
  });
});

describe.skipIf(platform.value !== "win32")("the image path of a process", () => {
  const running = async () => {
    const exe = join(temp(), "running \u00e9\u4e2d.exe");
    realFs.copyFileSync(process.execPath, exe);
    const child = realSpawn(exe, ["-e", "console.log(1); setTimeout(() => {}, 60000)"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    await new Promise((done) => child.stdout!.once("data", done));
    const end = async () => {
      const ended = new Promise((done) => child.once("exit", done));
      child.kill();
      await ended;
    };
    return { exe, pid: child.pid!, created: (await processInfoAsync(child.pid!))!.created, end };
  };

  it("gives the held process's full image path, not one looked up by name, and refuses another creation time", { timeout: 90_000 }, async () => {
    const p = await running();
    const h = raw(HELPER_SCRIPT, startArgs(HELPER_SCRIPT));
    try {
      const ask = (created: number) => h.ask({ id: 1, verb: "identity", args: { pid: p.pid, created } });
      const path = async () => ((await ask(p.created)).result.image as string).toLowerCase();
      const real = realFs.realpathSync.native(p.exe).toLowerCase();
      expect(await path()).toBe(real);
      realFs.renameSync(p.exe, `${p.exe}.moved.exe`);
      realFs.writeFileSync(p.exe, "");
      expect(await path()).toBe(`${real}.moved.exe`);
      expect(await ask(p.created + 1)).toMatchObject({ ok: false, error: expect.stringContaining("is not the one that was checked") });
      expect(await h.ask({ id: 1, verb: "identity", args: { pid: p.pid } })).toMatchObject({ ok: false });
    } finally {
      h.child.kill();
      await p.end();
    }
  });

  it("writes the identity request with the PID and creation time, and refuses other values", async () => {
    const f = fake(() => ({ image: "C:\\w.exe" }));
    const h = createHelper({ spawn: f.spawn });
    expect(await h.identity(7, 1000)).toEqual({ image: "C:\\w.exe" });
    expect(f.requests.map((r) => [r.verb, r.args])).toEqual([["identity", { pid: 7, created: 1000 }]]);
    expect(await h.identity(7, -1)).toEqual({ unavailable: "identity was not sent: its arguments are not valid" });
  });
});
