import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const home = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "emcp-cursor-"));
  process.env.USERPROFILE = process.env.HOME = dir;
  return dir;
});

import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readSync, renameSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadConfig } from "../../src/config.js";
import { WorkbenchClient } from "../../src/workbench/client.js";
import { WATCH_DIR, newEventCursor } from "../../src/watchdog/wb-watch.js";
import { eventLines } from "../../src/workbench/status.js";
import { registerWbState } from "../../src/tools/wb-state.js";

vi.mock("node:fs", async (orig) => {
  const fs = await orig<typeof import("node:fs")>();
  return { ...fs, openSync: vi.fn(fs.openSync), fstatSync: vi.fn(fs.fstatSync), readSync: vi.fn(fs.readSync), closeSync: vi.fn(fs.closeSync) };
});
const real = await vi.importActual<typeof import("node:fs")>("node:fs");
const eio = () => Object.assign(new Error("EIO"), { code: "EIO" });
afterEach(() => [openSync, fstatSync, readSync, closeSync].forEach((f) => vi.mocked(f).mockReset()));

afterAll(() => rmSync(home, { recursive: true, force: true }));
beforeEach(() => {
  rmSync(WATCH_DIR, { recursive: true, force: true });
  mkdirSync(WATCH_DIR, { recursive: true });
  writeFileSync(join(WATCH_DIR, "70.json"), JSON.stringify({ pid: 70, watcherPid: 1, state: "ok", since: 0, updated: 0, lastLines: [], actions: [], owned: false, dismiss: "never", autoRecover: false, host: "127.0.0.1", port: 5775, started: 1, stockImage: true }));
});

const events = join(WATCH_DIR, "events.jsonl");
const line = (action: string, t = Date.now() + 1000) => JSON.stringify({ t, pid: 70, action, kind: "dialog", host: "127.0.0.1", port: 5775, started: 1 }) + "\n";
const replace = (text: string) => {
  writeFileSync(events + ".new", text);
  renameSync(events + ".new", events);
};

type Reply = { content: { text: string }[] };

function session() {
  const client = new WorkbenchClient("127.0.0.1", 5775, loadConfig());
  vi.spyOn(client, "call").mockResolvedValue({ mode: "edit" });
  const tools = new Map<string, (a: object) => Promise<Reply>>();
  const server = { registerTool: (name: string, _d: unknown, f: (a: object) => Promise<Reply>) => tools.set(name, f) } as unknown as McpServer;
  registerWbState(server, client);
  return async () => (await tools.get("wb_state")!({})).content[0].text;
}

const footer = (...actions: string[]) =>
  `**Workbench State**\n\nStartup project (-gproj): unknown\nEMCP handler evidence: unknown.\nRuntime: EMCP_WB_GetState replied.\n- **Mode:** edit\n\n---\n\`Workbench: disconnected\`${actions.map((a) => `\n\`Watchdog: ${a}\``).join("")}`;

describe("the footer's event cursor", () => {
  it("shows each of two sessions every event once, also two of the same millisecond across two reads", async () => {
    const one = session();
    const two = session();
    const t = Date.now() + 1000;
    appendFileSync(events, line("first", t));
    expect(await one()).toBe(footer("first"));
    appendFileSync(events, line("second, same millisecond", t));
    expect(await one()).toBe(footer("second, same millisecond"));
    expect(await one()).toBe(footer());
    expect(await two()).toBe(footer("first", "second, same millisecond"));
    expect(await two()).toBe(footer());
  });

  it("starts at the file's end: an event stamped like the session's start and written after it is shown once", async () => {
    appendFileSync(events, line("before the session, stamped later", 200));
    vi.spyOn(Date, "now").mockReturnValue(100);
    const s = session();
    vi.mocked(Date.now).mockRestore();
    appendFileSync(events, line("in the same millisecond", 100));
    expect(await s()).toBe(footer("in the same millisecond"));
    expect(await s()).toBe(footer());
  });

  it("with no log at the start, an event stamped like the session's start is shown once", async () => {
    vi.spyOn(Date, "now").mockReturnValue(100);
    const s = session();
    vi.mocked(Date.now).mockRestore();
    appendFileSync(events, line("the first ever", 100));
    expect(await s()).toBe(footer("the first ever"));
    expect(await s()).toBe(footer());
  });

  it("leaves a half written line for the next read", async () => {
    const s = session();
    const whole = line("slow writer");
    appendFileSync(events, whole.slice(0, 20));
    expect(await s()).toBe(footer());
    appendFileSync(events, whole.slice(20));
    expect(await s()).toBe(footer("slow writer"));
  });

  it("reads a replaced or shortened log from its start, and repeats nothing from before the session", async () => {
    const s = session();
    appendFileSync(events, line("a long first line that sets the offset far into the file"));
    await s();
    writeFileSync(events + ".new", line("before this session", 5) + line("after the log was replaced, with a line longer than the one it replaces"));
    renameSync(events + ".new", events);
    expect(await s()).toBe(footer("after the log was replaced, with a line longer than the one it replaces"));
    writeFileSync(events, line("after a cut"));
    expect(await s()).toBe(footer("after a cut"));
    rmSync(events);
    expect(await s()).toBe(footer());
    appendFileSync(events, line("a new file"));
    expect(await s()).toBe(footer("a new file"));
  });

  const early = () => {
    vi.spyOn(Date, "now").mockReturnValue(100);
    const s = session();
    vi.mocked(Date.now).mockRestore();
    return s;
  };

  it.each([
    ["an old event", line("old", 99)],
    ["nothing", ""],
  ])("after a replacement holding %s, reads later appends by position, also one stamped at the start", async (_what, held) => {
    appendFileSync(events, line("first log", 1));
    const s = early();
    replace(held);
    expect(await s()).toBe(footer());
    appendFileSync(events, line("appended", 100));
    expect(await s()).toBe(footer("appended"));
    expect(await s()).toBe(footer());
  });

  it("still times a line that was half written at the first read of a replacement, and only that one", async () => {
    appendFileSync(events, line("first log", 1));
    const s = early();
    const old = line("old, half copied", 5);
    replace(line("old", 99) + old.slice(0, 10));
    expect(await s()).toBe(footer());
    appendFileSync(events, old.slice(10, 20));
    expect(await s()).toBe(footer());
    appendFileSync(events, old.slice(20) + line("appended", 100));
    expect(await s()).toBe(footer("appended"));
  });

  it("leaves the cursor alone when a read fails: nothing is repeated and nothing is lost", async () => {
    const s = session();
    appendFileSync(events, line("A"));
    expect(await s()).toBe(footer("A"));
    renameSync(events, events + ".original");
    writeFileSync(events, line("in the replacement"));
    vi.mocked(readSync).mockImplementationOnce(() => {
      throw Object.assign(new Error("EIO"), { code: "EIO" });
    });
    expect(await s()).toBe(footer());
    renameSync(events + ".original", events);
    expect(await s()).toBe(footer());
    appendFileSync(events, line("B"));
    expect(await s()).toBe(footer("B"));
  });
});

describe("one read of the log is one transaction over the cursor", () => {
  const positioned = () => {
    writeFileSync(events, line("first log", 1));
    vi.spyOn(Date, "now").mockReturnValue(100);
    const cursor = newEventCursor(WATCH_DIR);
    vi.mocked(Date.now).mockRestore();
    return cursor;
  };
  const short = (most: number) =>
    vi.mocked(readSync).mockImplementationOnce(((fd: number, buf: Buffer, at: number, length: number, position: number) =>
      real.readSync(fd, buf, at, Math.min(length, most), position)) as typeof readSync);

  it("leaves the cursor alone when the read ends early, and never shows the unread old lines as new", () => {
    const cursor = positioned();
    replace(line("old-a", 5) + line("old-b", 6));
    const before = JSON.stringify(cursor);
    short(line("old-a", 5).length);
    vi.mocked(readSync).mockImplementationOnce(() => 0);
    expect(eventLines(WATCH_DIR, cursor)).toEqual([]);
    expect(JSON.stringify(cursor)).toBe(before);
    expect(eventLines(WATCH_DIR, cursor)).toEqual([]);
    expect(eventLines(WATCH_DIR, cursor)).toEqual([]);
    appendFileSync(events, line("appended", 100));
    expect(eventLines(WATCH_DIR, cursor)).toEqual(["appended"]);
  });

  it("reads on after a short read until the whole range is in", () => {
    const cursor = positioned();
    appendFileSync(events, line("one") + line("two"));
    short(7);
    short(11);
    expect(eventLines(WATCH_DIR, cursor)).toEqual(["one", "two"]);
    expect(eventLines(WATCH_DIR, cursor)).toEqual([]);
  });

  it("leaves the cursor alone when the close fails, and a retry shows the event once", () => {
    const cursor = positioned();
    replace(line("new"));
    const before = JSON.stringify(cursor);
    vi.mocked(closeSync).mockImplementationOnce((fd) => {
      real.closeSync(fd);
      throw eio();
    });
    expect(eventLines(WATCH_DIR, cursor)).toEqual([]);
    expect(JSON.stringify(cursor)).toBe(before);
    expect(eventLines(WATCH_DIR, cursor)).toEqual(["new"]);
    expect(eventLines(WATCH_DIR, cursor)).toEqual([]);
  });

  it.each([
    ["open", openSync],
    ["fstat", fstatSync],
  ])("leaves the cursor alone when the %s fails", (_what, call) => {
    const cursor = positioned();
    replace(line("new"));
    const before = JSON.stringify(cursor);
    vi.mocked(call as () => never).mockImplementationOnce(() => {
      throw eio();
    });
    expect(eventLines(WATCH_DIR, cursor)).toEqual([]);
    expect(JSON.stringify(cursor)).toBe(before);
    expect(eventLines(WATCH_DIR, cursor)).toEqual(["new"]);
  });
});
