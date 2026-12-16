import { describe, it, expect, vi, afterEach } from "vitest";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadToken } from "../../src/http/token.js";
import { tempDir } from "./helpers.js";

type Hook = (...args: any[]) => void;
const stub = vi.hoisted(() => ({
  tempByte: undefined as number | undefined,
  calls: [] as [string, any[]][],
  before: {} as Record<string, Hook | undefined>,
  after: {} as Record<string, Hook | undefined>,
}));
vi.mock("node:crypto", async (orig) => {
  const crypto = await orig<typeof import("node:crypto")>();
  return {
    ...crypto,
    randomBytes: (size: number) =>
      size === 8 && stub.tempByte !== undefined ? Buffer.alloc(size, stub.tempByte) : crypto.randomBytes(size),
  };
});
vi.mock("node:fs", async (orig) => {
  const fs = await orig<typeof import("node:fs")>();
  const watched = (name: "writeFileSync" | "openSync" | "closeSync" | "linkSync" | "readFileSync" | "rmSync" | "unlinkSync" | "renameSync") =>
    (...args: any[]) => {
      stub.calls.push([name, args]);
      const [before, after] = [stub.before[name], stub.after[name]];
      delete stub.before[name];
      delete stub.after[name];
      before?.(...args);
      const result = (fs[name] as any)(...args);
      after?.(...args);
      return result;
    };
  return {
    ...fs,
    writeFileSync: watched("writeFileSync"),
    openSync: watched("openSync"),
    closeSync: watched("closeSync"),
    rmSync: watched("rmSync"),
    unlinkSync: watched("unlinkSync"),
    renameSync: watched("renameSync"),
    linkSync: watched("linkSync"),
    readFileSync: watched("readFileSync"),
  };
});

const fail = (code: string) => () => {
  throw Object.assign(new Error(code), { code });
};

describe("HTTP token file", () => {
  const fresh = () => join(tempDir(), "home");
  const file = (dir: string) => join(dir, "http-token");
  const calls = (name: string) => stub.calls.filter(([n]) => n === name).map(([, args]) => args);
  afterEach(() => {
    stub.calls.length = 0;
    stub.before = {};
    stub.after = {};
    stub.tempByte = undefined;
  });
  const removals = () => [...calls("rmSync"), ...calls("unlinkSync")].map(([path]) => path);

  it("is created on the first start, in a folder that is made, exclusively and private", () => {
    const dir = fresh();
    expect(existsSync(dir)).toBe(false);
    const token = loadToken(dir) as string;
    expect(calls("openSync").map(([, ...how]) => how)).toEqual([["wx", 0o600]]);
    expect(readFileSync(file(dir), "utf-8")).toBe(token);
    expect(readdirSync(dir)).toEqual(["http-token"]);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(token, "base64url")).toHaveLength(32);
    expect(loadToken(fresh())).not.toBe(token);
  });

  it("is published by a link, never written under its own name", () => {
    const dir = fresh();
    loadToken(dir);
    const touched = [...calls("writeFileSync"), ...calls("openSync"), ...calls("rmSync"), ...calls("unlinkSync")];
    for (const [path] of touched) expect(path).not.toBe(file(dir));
    expect(calls("renameSync")).toEqual([]);
    expect(calls("linkSync").map((args) => args[1])).toEqual([file(dir)]);
    expect(removals()).toEqual([calls("openSync")[0][0]]);
  });

  it("refuses when the temporary name is taken, and leaves that file alone", () => {
    const dir = tempDir();
    const taken = `${file(dir)}.${"ab".repeat(8)}.tmp`;
    writeFileSync(taken, "keep");
    stub.calls.length = 0;
    stub.tempByte = 0xab;
    expect(() => loadToken(dir)).toThrow(`HTTP token file "${file(dir)}" cannot be created or read (EEXIST). Not starting.`);
    expect(removals()).toEqual([]);
    expect(readFileSync(taken, "utf-8")).toBe("keep");
    expect(existsSync(file(dir))).toBe(false);
  });

  it.each([
    ["after its write", "after", "writeFileSync"],
    ["before its link", "before", "linkSync"],
  ] as const)("is the same for two first starts, the second running %s", (_name, when, call) => {
    const dir = fresh();
    let second = "";
    stub[when][call] = () => void (second = loadToken(dir) as string);
    const first = loadToken(dir);
    expect(second).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first).toBe(second);
    expect(readFileSync(file(dir), "utf-8")).toBe(first);
    expect(readdirSync(dir)).toEqual(["http-token"]);
  });

  it.each([
    ["the write of the temporary file", "before", "writeFileSync", "ENOSPC"],
    ["the close of the temporary file", "after", "closeSync", "EIO"],
    ["the link", "before", "linkSync", "EACCES"],
  ] as const)("refuses when %s fails, reads nothing and leaves nothing", (_name, when, call, code) => {
    const dir = fresh();
    stub[when][call] = fail(code);
    expect(() => loadToken(dir)).toThrow(`HTTP token file "${file(dir)}" cannot be created or read (${code}). Not starting.`);
    expect(calls("readFileSync")).toEqual([]);
    expect(removals()).toEqual([calls("openSync")[0][0]]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("is reused by the second start, byte for byte", () => {
    const dir = fresh();
    const token = loadToken(dir);
    const bytes = readFileSync(file(dir));
    expect(loadToken(dir)).toBe(token);
    expect(readFileSync(file(dir))).toEqual(bytes);
  });

  it("may end in one newline", () => {
    for (const end of ["\n", "\r\n"]) {
      const dir = tempDir();
      writeFileSync(file(dir), "a".repeat(43) + end);
      expect(loadToken(dir)).toBe("a".repeat(43));
    }
  });

  it.each([
    ["empty", ""],
    ["short", "a".repeat(42)],
    ["long", "a".repeat(44)],
    ["not base64url", "a".repeat(42) + "="],
    ["two newlines", "a".repeat(43) + "\n\n"],
    ["a leading space", " " + "a".repeat(43)],
  ])("that is %s refuses and is left unchanged", (_name, content) => {
    const dir = tempDir();
    writeFileSync(file(dir), content);
    let message = "";
    try {
      loadToken(dir);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toBe(`HTTP token file "${file(dir)}" does not hold a token (43 base64url characters). Not starting.`);
    expect(readFileSync(file(dir), "utf-8")).toBe(content);
  });

  it("that cannot be read refuses and names the file", () => {
    const dir = tempDir();
    mkdirSync(file(dir));
    expect(() => loadToken(dir)).toThrow(`HTTP token file "${file(dir)}" cannot be created or read`);
  });

  it("created by another start between the check and the create is read", () => {
    const dir = tempDir();
    stub.before.linkSync = () => writeFileSync(file(dir), "w".repeat(43));
    expect(loadToken(dir)).toBe("w".repeat(43));
    expect(removals()).toEqual([calls("openSync")[0][0]]);
    expect(readFileSync(file(dir), "utf-8")).toBe("w".repeat(43));
    expect(readdirSync(dir)).toEqual(["http-token"]);
  });

  it("that exists is only read: the second start writes nothing", () => {
    const dir = fresh();
    loadToken(dir);
    stub.calls.length = 0;
    loadToken(dir);
    expect(stub.calls.map(([name]) => name)).toEqual(["readFileSync"]);
  });
});