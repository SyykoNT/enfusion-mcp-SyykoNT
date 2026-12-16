import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isAlive, gameImageRows } from "../../src/utils/process.js";
import { publishStartJson, takeGameStart } from "../../src/utils/generic-proc.js";
import { buildHarmlessExe, copyExe, setSleep } from "../helpers/harmless-exe.js";

let root: string;
const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const runner = fileURLToPath(new URL("../helpers/game-start-child.ts", import.meta.url));
let n = 0;
let template = "";
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function until<T>(read: () => T | undefined): Promise<T> {
  for (const end = Date.now() + 20_000; Date.now() < end;) {
    const val = read();
    if (val !== undefined) return val;
    await pause(50);
  }
  throw new Error("timed out waiting for the fixture");
}

async function fixture(image = "EmcpStandin.exe") {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const port = (probe.address() as {port: number}).port;
  await new Promise<void>((done) => probe.close(() => done()));
  const cwd = join(root, `case${n++}`);
  mkdirSync(cwd);
  const exe = copyExe(template, join(cwd, image));
  writeFileSync(join(cwd, "Lane.exe"), "");
  writeFileSync(join(cwd, "ArmaReforgerWorkbenchSteamDiag.exe"), "");
  setSleep(exe, 120_000);
  const append = join(cwd, "writes");
  const profile = join(cwd, "profile with spaces");
  const has = (f: string) => existsSync(f) ? readFileSync(f, "utf-8") : undefined;
  const pids = () => readdirSync(cwd).flatMap((f) => {
    const m = new RegExp(`^${basename(exe).replace(".", "\\.")}\\.(\\d+)\\.txt$`).exec(f);
    return m ? [Number(m[1])] : [];
  });
  const records = () => readdirSync(cwd).filter((f) => f.endsWith(".emcp-instance.json"));
  const writes = () => (has(append) ?? "").trim().split("\n").filter(Boolean);
  const callers = new Set<ReturnType<typeof spawn>>();
  const call = (lane: string, mode = "start") => {
    const out = join(cwd, `result${n++}.json`);
    const child = spawn(process.execPath, ["--import", tsx, runner, JSON.stringify({ out, exe, cwd, profile, lane, append, port, mode })], {
      windowsHide: true, stdio: "ignore", env: { ...process.env, HOME: root, USERPROFILE: root },
    });
    callers.add(child);
    child.once("close", () => callers.delete(child));
    return new Promise<{ pid?: number; file?: string; error?: string }>((done, fail) => {
      child.once("error", fail);
      child.once("close", () => {
        try {
          done(existsSync(out) ? JSON.parse(readFileSync(out, "utf-8")) : { error: "caller ended without a reply" });
        } catch (e) { fail(e); }
      });
    });
  };
  return { cwd, exe, port, call, callers, pids, records, writes, has };
}

function inCase<T extends unknown[]>(run: (f: Awaited<ReturnType<typeof fixture>>, ...args: T) => Promise<void>, image?: string) {
  return async (...args: T) => {
    const f = await fixture(image);
    try {
      await run(f, ...args);
    } finally {
      await Promise.all([...f.callers].map(child => new Promise<void>(done => {
        child.once("close", () => done());
        child.kill("SIGKILL");
      })));
      writeFileSync(`${f.exe}.stop`, "");
      const running = (await gameImageRows([basename(f.exe)])).filter(p => p.exe?.toLowerCase() === f.exe.toLowerCase());
      const pids = [...new Set([...f.pids(), ...running.map(p => p.pid)])];
      await until(() => pids.every((pid) => !isAlive(pid)) || undefined);
      rmSync(f.cwd, { recursive: true, maxRetries: 10, retryDelay: 100 });
      expect(pids.filter(isAlive)).toEqual([]);
      expect(existsSync(f.cwd)).toBe(false);
    }
  };
}

describe.skipIf(process.platform !== "win32")("process-owned game start lock", { timeout: 120_000 }, () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "emcp-game-start-"));
    template = buildHarmlessExe(join(root, "harmless.exe"));
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  async function one(f: Awaited<ReturnType<typeof fixture>>, a: ReturnType<typeof f.call>, b: ReturnType<typeof f.call>, lane?: string) {
    const rs = await Promise.all([a, b]);
    expect(rs.filter((r) => r.pid), JSON.stringify(rs)).toHaveLength(1);
    expect(rs.filter((r) => r.error)[0]?.error).toMatch(/already in use by PID/);
    expect(f.writes()).toHaveLength(1);
    const file = rs.find((r) => r.file)!.file!;
    expect(f.records()).toEqual([basename(file)]);
    if (lane) {
      expect(f.writes()).toEqual([lane]);
      expect(JSON.parse(readFileSync(file, "utf-8")).netApiPort).toBe(5774 + Number(lane.slice(1)));
    }
  }

  it("two lanes contend on one initially free profile; one write and one record", inCase(async (f) => {
    await one(f, f.call("W2"), f.call("W3"));
  }));

  it("the locked caller publishes a replacement without modifying another hard link to the previous file", inCase(async (f) => {
    const file = join(f.cwd, "record.json");
    const alias = join(f.cwd, "alias.json");
    writeFileSync(file, "previous bytes");
    linkSync(file, alias);
    const lock = await takeGameStart(f.port);
    if (lock === "busy") throw new Error("fixture lock was unexpectedly busy");
    try {
      expect(await lock.spawn({ exe: f.exe, args: [], cwd: f.cwd, hide: true })).toMatchObject({ kind: "spawned" });
      await until(() => f.pids()[0]);
      await publishStartJson(lock, file, { next: true }, "test record");
      expect(JSON.parse(readFileSync(file, "utf-8"))).toEqual({ next: true });
      expect(readFileSync(alias, "utf-8")).toBe("previous bytes");
    } finally {
      lock.close();
    }
  }));

  it("the starting MCP dies before its spawn; exactly one contender starts", inCase(async (f) => {
    const dead = f.call("W1", "pauseBefore");
    process.kill(Number(await until(() => f.has(join(f.cwd, "mark")))), "SIGKILL");
    expect((await dead).error).toContain("without a reply");
    await one(f, f.call("W2"), f.call("W3"));
  }));

  it("the starting MCP dies after spawning; both contenders see its unrecorded child", inCase(async (f) => {
    const dead = f.call("W1", "pauseAfter");
    const owner = Number(await until(() => f.has(join(f.cwd, "mark"))));
    const child = await until(() => f.pids()[0]);
    process.kill(owner, "SIGKILL");
    expect((await dead).error).toContain("without a reply");
    for (const r of await Promise.all([f.call("W2"), f.call("W3")])) expect(r.error).toContain(`already in use by PID ${child}`);
    expect(f.pids()).toEqual([child]);
    expect(f.records()).toEqual([]);
    expect(f.writes()).toEqual(["W1"]);
  }));

  async function stops(f: Awaited<ReturnType<typeof fixture>>, lane: string) {
    const result = await f.call(lane, "stop");
    expect(result.error).toBeUndefined();
    expect(result.pid).toBeGreaterThan(0);
    expect(isAlive(result.pid!)).toBe(false);
    expect(JSON.parse(readFileSync(result.file!, "utf8")).pid).toBe(result.pid);
  }

  it("W1 locks, spawns, publishes and explicitly stops the held child", inCase((f) => stops(f, "W1")));
  it.skipIf(!/^[1-9]\d*$/.test(process.env.EMCP_GRANTED_IMAGE_TESTS ?? ""))(
    "W2 locks, spawns, publishes and explicitly stops the held child",
    inCase((f) => stops(f, "W2"), "ArmaReforgerSteam.exe"),
  );

  it("a live holder kept beyond 30 seconds refuses without any write", inCase(async (f) => {
    const outsider = createServer();
    await new Promise<void>(done => outsider.listen(f.port, "127.0.0.1", done));
    try {
      const since = Date.now();
      expect((await f.call("W2")).error).toMatch(/^Game start lock is busy after 30 s/);
      expect(Date.now() - since).toBeGreaterThanOrEqual(29_500);
      expect(outsider.listening).toBe(true);
      expect(f.writes()).toEqual([]);
      expect(f.records()).toEqual([]);
    } finally {
      outsider.close();
    }
  }));

  it.each([["W1", "W2"], ["W2", "W1"]])("%s keeps its lock after a helper exits; %s waits and refuses", inCase(async (f, first: string, second: string) => {
    const mark = join(f.cwd, "mark");
    const a = f.call(first, "helperExit");
    await until(() => f.has(mark));
    await one(f, a, f.call(second), first);
  }));
});
