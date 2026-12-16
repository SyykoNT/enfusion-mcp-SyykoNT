import { describe, it, expect, afterAll, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, symlinkSync, realpathSync, renameSync, chmodSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { execFileSync } from "node:child_process";
import { caseSensitiveDir } from "../helpers/case-sensitive-dir.js";
import { createHash } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import { registerPakExtract, createExclusive } from "../../src/tools/pak-extract.js";
import { laneActingRefusal } from "../../src/utils/lane-acting.js";
import { heldSeam, type Command } from "../../src/utils/held-files.js";
import { PakVirtualFS } from "../../src/pak/vfs.js";
import { buildTestPak, buildRdb } from "../pak/test-pak.js";
import { makeFakeStack, G } from "../pak/fake-stack.js";
import { sparseFile } from "../helpers/sparse-file.js";

const sys = vi.hoisted(() => ({ random: "", afterClose: undefined as (() => void) | undefined }));
vi.mock("node:fs", async (orig) => {
  const m = await orig<typeof import("node:fs")>();
  return {
    ...m,
    closeSync: (fd: number) => {
      m.closeSync(fd);
      const act = sys.afterClose;
      sys.afterClose = undefined;
      act?.();
    },
  };
});
vi.mock("node:crypto", async (orig) => {
  const m = await orig<typeof import("node:crypto")>();
  return { ...m, randomBytes: (n: number) => (sys.random ? Buffer.from(sys.random, "hex") : m.randomBytes(n)) };
});

const root = mkdtempSync(join(tmpdir(), "emcp-px-"));
const game = join(root, "game");
const data = join(game, "addons", "data");
mkdirSync(join(data, "Loose"), { recursive: true });
const text = "\uFEFFSCR_Conf {\r\n m_s \"héllo\"\r\n}\r\n";
const edds = Buffer.from([0xff, 0xfe, 0x00, 0x01, 0x80, 0x81, 0x00, 0x00, 0xc3, 0x28, 0x0a, 0x0d]);
const xob = Buffer.from(Array.from({ length: 600 }, (_, i) => i % 256));
const loose = Buffer.from([0x00, 0xff, 0x00, 0x7f]);
writeFileSync(join(data, "data.pak"), buildTestPak([
  { path: "Configs/Text.conf", content: text, compress: true },
  { path: "Textures/Bin.edds", content: edds, compress: false },
  { path: "Models/Packed.xob", content: xob, compress: true },
  { path: "Prefabs/Char.et", content: "GenericEntity {\n}\n", compress: true },
]));
writeFileSync(join(data, "resourceDatabase.rdb"), buildRdb({ "Prefabs/Char.et": G.character }));
writeFileSync(join(data, "Loose", "Raw.bin"), loose);
const fake = makeFakeStack();
PakVirtualFS.invalidate();

const scratch = join(root, "scratch");
const outside = join(root, "outside");
mkdirSync(outside);
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const base = { gamePath: game, projectPath: fake.config.projectPath, workshopPath: fake.config.workshopPath } as Config;

afterAll(() => {
  PakVirtualFS.invalidate();
  rmSync(root, { recursive: true, force: true });
  rmSync(fake.root, { recursive: true, force: true });
});

type Reply = { content: { text: string }[]; isError?: boolean };
const extractor = (config: Config = base) => {
  let h!: (a: Record<string, unknown>) => Promise<Reply>;
  registerPakExtract({ registerTool: (_n: string, _d: unknown, fn: typeof h) => { h = fn; } } as unknown as McpServer, config, scratch);
  return async (a: Record<string, unknown>) => {
    const r = await h(a);
    return { err: !!r.isError, text: r.content[0].text };
  };
};
const extract = extractor();
const savedPath = (t: string) => /^Saved: (.+)$/m.exec(t)![1];
const refusedOneLine = (r: { err: boolean; text: string }) => {
  expect(r.err).toBe(true);
  expect(r.text).not.toContain("\n");
};

let canJunction = true;
try {
  const probe = join(root, "probe-link");
  symlinkSync(outside, probe, "junction");
  rmSync(probe);
} catch {
  canJunction = false;
}

describe.skipIf(!canJunction)("pak_extract: a redirected scratch folder", () => {
  function redirected(link: string[]) {
    const home = mkdtempSync(join(root, "home-"));
    const target = mkdtempSync(join(root, "elsewhere-"));
    writeFileSync(join(target, "sentinel.txt"), "keep");
    mkdirSync(join(home, ...link.slice(0, -1)), { recursive: true });
    symlinkSync(target, join(home, ...link), "junction");
    let h!: (a: Record<string, unknown>) => Promise<Reply>;
    registerPakExtract({ registerTool: (_n: string, _d: unknown, fn: typeof h) => { h = fn; } } as unknown as McpServer, base, join(home, "scratch", "extract"), home);
    return { target, home, run: async (a: Record<string, unknown>) => h(a) };
  }

  it.each([[["scratch"]], [["scratch", "extract"]]])("writes nothing when %j is a junction", async (link) => {
    const { target, home, run } = redirected(link);
    for (const outPath of [undefined, join(home, "scratch", "extract", "x.conf"), join(target, "x.conf")]) {
      const r = await run({ path: "Configs/Text.conf", ...(outPath ? { outPath } : {}) });
      expect(r.isError, outPath).toBe(true);
    }
    expect(readdirSync(target)).toEqual(["sentinel.txt"]);
  });
});

describe("pak_extract: bytes", () => {
  it("refuses on W2 when no live write check is registered", async () => {
    const config = { ...base, lane: "W2" };
    const outPath = "no-check.bin";
    const r = await extractor(config)({ path: "Loose/Raw.bin", outPath });
    expect(r.err).toBe(true);
    expect(r.text).toContain(laneActingRefusal(config, "writing files"));
    expect(existsSync(join(scratch, outPath))).toBe(false);
  });
  it("saves a compressed text entry unchanged (BOM and CRLF kept) and reports its SHA-256 and GUID", async () => {
    const r = await extract({ path: "Configs/Text.conf" });
    expect(r.err).toBe(false);
    const want = Buffer.from(text, "utf-8");
    const file = savedPath(r.text);
    expect(file.toLowerCase()).toBe(join(scratch, "game", "Configs", "Text.conf").toLowerCase());
    expect(readFileSync(file).equals(want)).toBe(true);
    expect(r.text).toContain(`Size: ${want.length} bytes`);
    expect(r.text).toContain(`SHA-256: ${sha(want)}`);
    expect(r.text).toContain("Source: base game");
    const withGuid = await extract({ path: `{${G.character}}Prefabs/Char.et` });
    expect(withGuid.text).toContain(`GUID: {${G.character}}Prefabs/Char.et`);
  });

  it("saves binary entries unchanged: a stored one, a compressed one, and a loose game file", async () => {
    for (const [path, bytes] of [["Textures/Bin.edds", edds], ["Models/Packed.xob", xob], ["Loose/Raw.bin", loose]] as const) {
      const r = await extract({ path });
      expect(r.err).toBe(false);
      expect(readFileSync(savedPath(r.text)).equals(bytes)).toBe(true);
      expect(r.text).toContain(`SHA-256: ${sha(bytes)}`);
    }
  });

  it("takes the file from one addon's own layer: a packed Workshop addon and a loose project", async () => {
    const packed = await extract({ path: "Prefabs/Guerilla_Pants.et", addon: "ModB_BBBBBBBBBBBBBBBB" });
    expect(packed.err).toBe(false);
    expect(packed.text).toContain("Source: ModB, workshop");
    expect(packed.text).toContain(`GUID: {${G.guerilla}}Prefabs/Guerilla_Pants.et`);
    expect(readFileSync(savedPath(packed.text), "utf-8")).toContain("ItemVolume 2000");
    expect(savedPath(packed.text).toLowerCase()).toContain(join(scratch, "ModB").toLowerCase());

    const looseOne = await extract({ path: "Prefabs/Hash.et", addon: "AddonA" });
    expect(looseOne.text).toContain("Source: AddonA, loose");
    expect(readFileSync(savedPath(looseOne.text)).equals(readFileSync(join(fake.config.projectPath, "AddonA", "Prefabs", "Hash.et")))).toBe(true);
  });

  it("refuses a missing file, a directory and an unknown addon in one line, and writes nothing", async () => {
    const before = readdirSync(scratch, { recursive: true }).length;
    for (const a of [{ path: "Configs" }, { path: "Prefabs/Hash.et", addon: "NoSuchAddon" }]) refusedOneLine(await extract(a));
    const nope = await extract({ path: "Configs/Nope.conf" });
    expect([nope.err, nope.text]).toEqual([true, "File not found: Configs/Nope.conf\nNearest:\n  vanilla Configs/Text.conf"]);
    expect(readdirSync(scratch, { recursive: true }).length).toBe(before);
    expect((await extract({ path: "Configs/Texts.conf" })).text).toBe("File not found: Configs/Texts.conf\nNearest:\n  vanilla Configs/Text.conf");
  });

  it("saves a loose addon's real .meta through its file name, and names the dependency it shadows", async () => {
    const r = await extract({ path: "Pants_Base.et.meta", addon: "AddonA", outPath: "meta/Pants_Base.et.meta" });
    expect(r.err).toBe(false);
    expect(r.text.split("\n")[0]).toBe('"Pants_Base.et.meta" not found; serving Prefabs/Pants_Base.et.meta (the only file of that name)');
    expect(readFileSync(savedPath(r.text), "utf-8")).toContain(`{${G.shadow}}`);
    const shadow = await extract({ path: "Prefabs/Character_Base.et", addon: "AddonA", outPath: "meta/Character_Base.et" });
    expect(shadow.text.split("\n")[0]).toMatch(/^Also in (ArmaReforger, )?ModB: AddonA loads after them, so this copy wins and theirs are shadowed$/);
  });

  it("saves a path typed in another case under the pak's spelling, and says so", async () => {
    const r = await extract({ path: "configs/TEXT.conf", outPath: "cased/out.conf" });
    expect(r.err).toBe(false);
    expect(r.text.split("\n")[0]).toBe('"configs/TEXT.conf" not found; serving Configs/Text.conf (the same path in another case)');
    expect(r.text).toMatch(/^Saved: .*out\.conf$/m);
  });

  it("saves the one file a guessed path meant, and says which path it used", async () => {
    const r = await extract({ path: "Config/Text.conf", outPath: "guessed/Text.conf" });
    expect(r.err).toBe(false);
    expect(r.text.split("\n")[0]).toBe('"Config/Text.conf" not found; serving Configs/Text.conf (the only file of that name)');
    expect(readFileSync(savedPath(r.text)).equals(Buffer.from(text, "utf-8"))).toBe(true);
  });
});

describe("pak_extract: destination", () => {
  it("refuses a scratch destination inside a protected addon", async () => {
    const demo = join(scratch, "ProtectedDemo");
    mkdirSync(demo, { recursive: true });
    writeFileSync(join(demo, "addon.gproj"), 'GameProject {\n ID "PD"\n GUID "1212121212121212"\n}\n');
    const r = await extractor({ ...base, protectedAddons: ["1212121212121212"] } as Config)({ path: "Configs/Text.conf", outPath: "ProtectedDemo/Configs/T.conf" });
    expect(r.err).toBe(true);
    expect(r.text).toMatch(/inside the protected addon/);
    expect(existsSync(join(demo, "Configs"))).toBe(false);
  });

  it("creates missing folders for a relative outPath and for an absolute one inside the scratch folder", async () => {
    const rel = await extract({ path: "Configs/Text.conf", outPath: "mine/deep/a.conf" });
    expect(readFileSync(savedPath(rel.text)).equals(Buffer.from(text))).toBe(true);
    const abs = await extract({ path: "Configs/Text.conf", outPath: join(scratch, "abs", "b.conf") });
    expect(abs.err).toBe(false);
    expect(existsSync(join(scratch, "abs", "b.conf"))).toBe(true);
  });

  it("refuses '..' in path and in outPath, and an absolute outPath outside the allowed roots", async () => {
    const before = readdirSync(root, { recursive: true }).length;
    refusedOneLine(await extract({ path: "../Configs/Text.conf" }));
    refusedOneLine(await extract({ path: "Configs/../Text.conf" }));
    refusedOneLine(await extract({ path: "/Configs/Text.conf" }));
    refusedOneLine(await extract({ path: "Configs/Text.conf", outPath: "../escape.conf" }));
    const away = await extract({ path: "Configs/Text.conf", outPath: join(outside, "x.conf") });
    refusedOneLine(away);
    expect(away.text).toContain("inside no addon");
    refusedOneLine(await extract({ path: "Configs/Text.conf", outPath: "a:stream" }));
    expect(readdirSync(root, { recursive: true }).length).toBe(before);
  });

  it("refuses an absolute outPath with a device name or a trailing dot or space in a folder segment, and creates nothing", async () => {
    mkdirSync(scratch, { recursive: true });
    const before = readdirSync(root, { recursive: true }).length;
    for (const dir of ["CON", "sub.", "sub "]) {
      refusedOneLine(await extract({ path: "Configs/Text.conf", outPath: join(scratch, dir, "x.conf") }));
    }
    expect(readdirSync(root, { recursive: true }).length).toBe(before);
  });

  it.skipIf(!canJunction)("refuses a junction inside the scratch folder that points outside it", async () => {
    mkdirSync(scratch, { recursive: true });
    symlinkSync(outside, join(scratch, "jump"), "junction");
    const r = await extract({ path: "Configs/Text.conf", outPath: "jump/sub/x.conf" });
    refusedOneLine(r);
    expect(r.text).toContain("jump is a junction, link or other reparse point");
    expect(readdirSync(outside)).toEqual([]);
  });

  it("refuses the game, a Workshop cache, ENFUSION_FORBIDDEN_DIRS, the projects folder and a protected addon", async () => {
    const denied = join(root, "denied");
    mkdirSync(denied);
    writeFileSync(join(denied, "d.gproj"), 'GameProject {\n ID "Denied"\n GUID "DDDDDDDDDDDDDDDD"\n}\n');
    const prev = process.env.ENFUSION_FORBIDDEN_DIRS;
    process.env.ENFUSION_FORBIDDEN_DIRS = denied;
    try {
      const protectedAddon = join(fake.config.projectPath, "AddonA");
      const guarded = extractor({ ...base, protectedAddons: ["AddonA"] });
      const targets = [
        join(data, "out.conf"),
        join(fake.config.workshopPath!, "ModB_BBBBBBBBBBBBBBBB", "out.conf"),
        join(denied, "out.conf"),
        join(fake.config.projectPath, "out.conf"),
        join(protectedAddon, "Configs", "out.conf"),
      ];
      const texts: string[] = [];
      for (const outPath of targets) {
        const r = await guarded({ path: "Configs/Text.conf", outPath });
        refusedOneLine(r);
        expect(existsSync(outPath)).toBe(false);
        texts.push(r.text);
      }
      expect(texts[2]).toContain("ENFUSION_FORBIDDEN_DIRS");
      expect(texts[3]).toMatch(/inside no addon|projects folder/);
      expect(texts[4]).toContain("protected");
      expect(existsSync(join(protectedAddon, "Configs"))).toBe(false);

      const ok = await guarded({ path: "Configs/Text.conf", outPath: join(fake.config.projectPath, "ModC", "Configs", "out.conf") });
      expect(ok.err).toBe(false);
      expect(readFileSync(join(fake.config.projectPath, "ModC", "Configs", "out.conf")).equals(Buffer.from(text))).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.ENFUSION_FORBIDDEN_DIRS;
      else process.env.ENFUSION_FORBIDDEN_DIRS = prev;
    }
  });

  it("never overwrites: an existing file stays byte for byte and no temp file is left", async () => {
    const dir = join(scratch, "keep");
    mkdirSync(dir, { recursive: true });
    const mine = Buffer.from([1, 2, 3, 0xff]);
    writeFileSync(join(dir, "a.conf"), mine);
    const r = await extract({ path: "Configs/Text.conf", outPath: "keep/a.conf" });
    refusedOneLine(r);
    expect(r.text).toContain("already exists");
    expect(readFileSync(join(dir, "a.conf")).equals(mine)).toBe(true);
    expect(readdirSync(dir)).toEqual(["a.conf"]);
    expect(() => createExclusive(join(dir, "a.conf"), Buffer.from("other"))).toThrow(/already exists/);
    expect(readFileSync(join(dir, "a.conf")).equals(mine)).toBe(true);
    expect(readdirSync(dir)).toEqual(["a.conf"]);
    expect((await extract({ path: "Textures/Bin.edds", outPath: "twice.bin" })).err).toBe(false);
    refusedOneLine(await extract({ path: "Textures/Bin.edds", outPath: "twice.bin" }));
  });
});

describe.skipIf(!canJunction)("pak_extract: one bound destination (F6)", () => {
  it("takes the scratch route, held, for an alias into the scratch folder, and writes there when the alias is then turned away", async () => {
    mkdirSync(scratch, { recursive: true });
    const alias = join(root, "alias");
    const away = join(root, "turned-away");
    mkdirSync(away);
    symlinkSync(scratch, alias, "junction");
    const opens: Command[] = [];
    heldSeam.before = (c) => {
      if (c.op !== "open") return;
      opens.push(c);
      rmSync(alias);
      symlinkSync(away, alias, "junction");
      heldSeam.before = undefined;
    };
    try {
      const r = await extract({ path: "Configs/Text.conf", outPath: join(alias, "via-alias", "x.conf") });
      expect(r.err, r.text).toBe(false);
    } finally {
      heldSeam.before = undefined;
    }
    expect(readFileSync(join(scratch, "via-alias", "x.conf"), "utf-8")).toBe(text);
    expect(readdirSync(away)).toEqual([]);
    if (process.platform === "win32") {
      expect(opens.map((c) => [String(c.path).toLowerCase(), !!c.from, c.pin])).toEqual([[join(realpathSync.native(scratch), "via-alias").toLowerCase(), true, true]]);
    }
    rmSync(alias);
  });

  it("G1: where nothing is held, the bytes go into the one file created, and a file put at another name is never published or removed", () => {
    const dir = join(scratch, "substituted");
    mkdirSync(dir, { recursive: true });
    const dest = join(dir, "a.conf");
    const swapped: string[] = [];
    sys.afterClose = () => {
      for (const name of readdirSync(dir).filter((n) => n !== "a.conf")) {
        renameSync(join(dir, name), join(dir, `${name}.moved`));
        writeFileSync(join(dir, name), "foreign");
        swapped.push(name);
      }
      writeFileSync(join(dir, ".a.conf.0a0b0c0d.tmp"), "foreign");
    };
    sys.random = "0a0b0c0d";
    try {
      createExclusive(dest, Buffer.from("mine"));
    } finally {
      sys.afterClose = undefined;
      sys.random = "";
    }
    expect(readFileSync(dest, "utf-8")).toBe("mine");
    expect(readFileSync(join(dir, ".a.conf.0a0b0c0d.tmp"), "utf-8")).toBe("foreign");
    expect(swapped).toEqual([]);
  });
});

describe.runIf(process.platform === "win32")("pak_extract: the file is published through its own handle", () => {
  it("G1: a failed publish whose temporary file cannot be removed says so", async () => {
    const dest = join(scratch, "stuck", "x.conf");
    let stuck = "";
    heldSeam.before = (c) => {
      if (c.op !== "publish") return;
      heldSeam.before = undefined;
      writeFileSync(dest, "theirs");
      stuck = join(dirname(dest), readdirSync(dirname(dest)).find((n) => n.startsWith(".emcp-tmp-"))!);
      chmodSync(stuck, 0o444);
    };
    try {
      const r = await extract({ path: "Configs/Text.conf", outPath: "stuck/x.conf" });
      expect(r.err).toBe(true);
      expect(r.text).toContain("the temporary file could not be removed and is left in");
    } finally {
      heldSeam.before = undefined;
      if (stuck) chmodSync(stuck, 0o666);
    }
    expect(readFileSync(dest, "utf-8")).toBe("theirs");
  });

  const temps = (dir: string) => readdirSync(dir).filter((n) => n.startsWith(".emcp-tmp-"));
  const beforePublish = (act: () => void) => {
    heldSeam.before = (c) => {
      if (c.op !== "publish") return;
      heldSeam.before = undefined;
      act();
    };
  };

  it("a file put at the temp name after the create is neither published nor deleted, and the hash is of what was published", async () => {
    const dir = join(scratch, "handle");
    let tmp = "";
    let substituted = false;
    beforePublish(() => {
      tmp = join(dir, temps(dir)[0]);
      try {
        renameSync(tmp, join(dir, "aside"));
        writeFileSync(tmp, "theirs");
        substituted = true;
      } catch {
      }
    });
    const r = await extract({ path: "Configs/Text.conf", outPath: "handle/x.conf" });
    heldSeam.before = undefined;
    expect(tmp).not.toBe("");
    expect(r.err, r.text).toBe(false);
    const published = readFileSync(join(dir, "x.conf"));
    expect(published.toString()).toBe(text);
    expect(r.text).toContain(`SHA-256: ${sha(published)}`);
    expect(substituted).toBe(false);
    expect(readdirSync(dir)).toEqual(["x.conf"]);
  });

  it("a name taken before the publish is kept, and the temp goes through its handle", async () => {
    const dir = join(scratch, "taken");
    beforePublish(() => writeFileSync(join(dir, "x.conf"), "theirs"));
    const r = await extract({ path: "Configs/Text.conf", outPath: "taken/x.conf" });
    heldSeam.before = undefined;
    refusedOneLine(r);
    expect(r.text).toContain("already exists");
    expect(readFileSync(join(dir, "x.conf"), "utf-8")).toBe("theirs");
    expect(readdirSync(dir)).toEqual(["x.conf"]);
  });

  it("a file larger than one part arrives whole", async () => {
    const big = Buffer.alloc(9 * 1024 * 1024 + 5, 7);
    big.writeUInt32LE(0x12345678, 5 * 1024 * 1024);
    writeFileSync(join(data, "Loose", "Big.bin"), big);
    PakVirtualFS.invalidate();
    const parts: string[] = [];
    heldSeam.before = (c) => void parts.push(c.op);
    const r = await extract({ path: "Loose/Big.bin", outPath: "big/Big.bin" });
    heldSeam.before = undefined;
    expect(r.err, r.text).toBe(false);
    expect(parts.filter((p) => p === "fill")).toHaveLength(3);
    expect(readFileSync(join(scratch, "big", "Big.bin")).equals(big)).toBe(true);
  });
});

describe.runIf(process.platform === "win32")("pak_extract: the scratch folder in a case-sensitive folder", () => {
  it("G2: a sibling whose name differs from the scratch folder only in case is not scratch: it needs an addon", async (ctx) => {
    const { folder, reason } = caseSensitiveDir();
    if (!folder) return ctx.skip(reason);
    const own = join(folder, "scratch");
    const sibling = join(folder, "SCRATCH");
    mkdirSync(own);
    mkdirSync(sibling);
    let h!: (a: Record<string, unknown>) => Promise<Reply>;
    registerPakExtract({ registerTool: (_n: string, _d: unknown, fn: typeof h) => { h = fn; } } as unknown as McpServer, base, own);
    const r = await h({ path: "Configs/Text.conf", outPath: join(sibling, "x.conf") });
    expect(r.isError, r.content[0].text).toBe(true);
    expect(r.content[0].text).toContain("outside the scratch folder and inside no addon");
    expect(readdirSync(sibling)).toEqual([]);
    expect(readdirSync(own)).toEqual([]);
  });
});

const caseSensitive = (dir: string) => {
  mkdirSync(dir, { recursive: true });
  if (process.platform !== "win32") return "fsutil setCaseSensitiveInfo is Windows only";
  const probe = join(dir, "probe");
  try {
    const output = execFileSync("fsutil", ["file", "setCaseSensitiveInfo", dir, "enable"], { encoding: "utf8", windowsHide: true });
    writeFileSync(probe, "");
    if (existsSync(join(dir, "PROBE"))) return `probe and PROBE are not distinct in ${dir}: ${output.trim()}`;
  } catch (error) {
    return String(error);
  } finally {
    rmSync(probe, { force: true });
  }
};

describe("pak_extract: the folder's real spelling is the one written", () => {
  it.for(["Data", "data"])("a request inside %s writes only there, beside a folder that differs in case", async (name, ctx) => {
    const addon = join(fake.config.projectPath, `Cased${name === "Data" ? "Upper" : "Lower"}`);
    const reason = caseSensitive(addon);
    if (reason) return ctx.skip(reason);
    writeFileSync(join(addon, "addon.gproj"), 'GameProject {\n ID "Cased"\n GUID "ABABABABABABABAB"\n}\n');
    for (const d of ["Data", "data"]) mkdirSync(join(addon, d));
    const r = await extract({ path: "Configs/Text.conf", outPath: join(addon, name, "x.conf") });
    expect(r.err, r.text).toBe(false);
    expect(readdirSync(join(addon, name))).toEqual(["x.conf"]);
    expect(readdirSync(join(addon, name === "Data" ? "data" : "Data"))).toEqual([]);
    expect(savedPath(r.text)).toContain(`${sep}${name}${sep}x.conf`);
  });
});

const win = process.platform === "win32";
const drive = /^([A-Za-z]):/.exec(root)?.[1] ?? "C";
const adminShare = (p: string) => `\\\\localhost\\${drive}$\\${p.slice(3)}`;
const entries = (dir: string) => readdirSync(dir, { recursive: true }).length;
let shareReachable = false;
let canLinkToShare = false;
if (win) {
  try {
    shareReachable = existsSync(adminShare(outside));
  } catch {
    shareReachable = false;
  }
  if (shareReachable) {
    try {
      const probe = join(root, "probe-unc-link");
      symlinkSync(adminShare(outside), probe, "dir");
      rmSync(probe);
      canLinkToShare = true;
    } catch {
      canLinkToShare = false;
    }
  }
}
const addonFolder = (name: string) => {
  const dir = join(root, name);
  mkdirSync(dir);
  writeFileSync(join(dir, `${name}.gproj`), `GameProject {\n ID "${name}"\n GUID "EEEEEEEEEEEEEEEE"\n}\n`);
  return dir;
};

describe("pak_extract: destination path forms", () => {
  it("R4: a literal '..' segment in an absolute and in a relative outPath is blocked and nothing is created", async () => {
    mkdirSync(scratch, { recursive: true });
    const before = entries(root);
    for (const outPath of [`${scratch}${sep}..${sep}escape.conf`, `${scratch}${sep}a${sep}..${sep}..${sep}escape.conf`, `..${sep}escape.conf`, `sub${sep}..${sep}..${sep}escape.conf`]) {
      const r = await extract({ path: "Configs/Text.conf", outPath });
      refusedOneLine(r);
      expect(r.text).toContain("'..' segments are blocked");
    }
    expect(entries(root)).toBe(before);
  });

  it.skipIf(!win || !shareReachable)("R1: a loopback UNC outPath into a forbidden addon folder is refused in one line and the folder is unchanged", async () => {
    const folder = addonFolder("unc-forbidden");
    const prev = process.env.ENFUSION_FORBIDDEN_DIRS;
    process.env.ENFUSION_FORBIDDEN_DIRS = folder;
    try {
      const before = readdirSync(folder);
      const share = adminShare(folder);
      const forms = [`${share}\\out.conf`, `\\\\?\\UNC\\localhost\\${drive}$\\${folder.slice(3)}\\out.conf`, `${share}\\sub\\out.conf`];
      for (const outPath of forms) {
        const r = await extract({ path: "Configs/Text.conf", outPath });
        refusedOneLine(r);
        expect(r.text).toContain("drive letter path");
      }
      expect(readdirSync(folder)).toEqual(before);
      refusedOneLine(await extract({ path: "Configs/Text.conf", outPath: join(folder, "out.conf") }));
      expect(readdirSync(folder)).toEqual(before);
    } finally {
      if (prev === undefined) delete process.env.ENFUSION_FORBIDDEN_DIRS;
      else process.env.ENFUSION_FORBIDDEN_DIRS = prev;
    }
  });

  it.skipIf(!win)("R1: a \\\\server\\share path and other device paths are refused in one line, creating nothing", async () => {
    const before = entries(root);
    for (const outPath of ["\\\\pk4o2-nohost\\share\\x.conf", "\\\\?\\UNC\\pk4o2-nohost\\share\\x.conf", "\\\\.\\pipe\\x", "\\\\?\\Volume{00000000-0000-0000-0000-000000000000}\\x.conf", "\\rooted\\x.conf"]) {
      const r = await extract({ path: "Configs/Text.conf", outPath });
      refusedOneLine(r);
      expect(r.text).toContain("drive letter path");
    }
    expect(entries(root)).toBe(before);
  });

  it.skipIf(!win || !canLinkToShare)("R2: a link inside the scratch folder to a UNC path of an allowed-looking addon folder is refused", async () => {
    const target = addonFolder("unc-target");
    mkdirSync(scratch, { recursive: true });
    symlinkSync(adminShare(target), join(scratch, "uncjump"), "dir");
    const before = readdirSync(target);
    const r = await extract({ path: "Configs/Text.conf", outPath: "uncjump/Configs/x.conf" });
    refusedOneLine(r);
    expect(r.text).toContain(`${sep}uncjump is a junction, link or other reparse point`);
    expect(readdirSync(target)).toEqual(before);
  });

  it.skipIf(!win)("R3: the \\\\?\\X:\\ and \\\\.\\X:\\ forms of a scratch path are allowed and write the file", async () => {
    for (const [prefix, name] of [["\\\\?\\", "dev-q.conf"], ["\\\\.\\", "dev-d.conf"]]) {
      const file = join(scratch, "devpath", name);
      const r = await extract({ path: "Configs/Text.conf", outPath: `${prefix}${file}` });
      expect(r.err).toBe(false);
      expect(readFileSync(file).equals(Buffer.from(text))).toBe(true);
      expect(savedPath(r.text).toLowerCase()).toBe(file.toLowerCase());
    }
  });

  it("R6: drive-relative names, streams, reserved names, trailing dot or space are each refused in one line, creating nothing", async () => {
    mkdirSync(scratch, { recursive: true });
    const before = entries(root);
    const bad = [`${drive}:x.conf`, "x.conf::$DATA", "x.conf:s", "CON/x.conf", "a/NUL.txt", "a/com1", "LPT1.txt/x.conf", "a./x.conf", "a /x.conf", "x.conf.", "x.conf "];
    for (const outPath of bad) refusedOneLine(await extract({ path: "Configs/Text.conf", outPath }));
    for (const outPath of ["x.conf::$DATA", "x.conf:s", "NUL/x.conf"]) refusedOneLine(await extract({ path: "Configs/Text.conf", outPath: join(scratch, outPath) }));
    expect(entries(root)).toBe(before);
  });

  it.skipIf(!canJunction)("R6: a junction inside the scratch folder that points into the game folder is refused", async () => {
    mkdirSync(scratch, { recursive: true });
    symlinkSync(data, join(scratch, "togame"), "junction");
    const before = readdirSync(data);
    const r = await extract({ path: "Configs/Text.conf", outPath: "togame/out.conf" });
    refusedOneLine(r);
    expect(r.text).toContain("togame is a junction, link or other reparse point");
    expect(readdirSync(data)).toEqual(before);
  });
});

describe("pak_extract checks the size before reading", () => {
  it("refuses a file over the extract limit and writes nothing", async () => {
    const huge = sparseFile(join(fake.config.projectPath, "AddonA", "Huge.bin"), 600 * 1024 * 1024);
    try {
      const r = await extract({ path: "Huge.bin", addon: "AddonA", outPath: "huge/Huge.bin" });
      expect(r.err).toBe(true);
      expect(r.text).toMatch(/over the \d+ byte limit/);
      expect(existsSync(join(scratch, "huge", "Huge.bin"))).toBe(false);
    } finally {
      rmSync(huge, { force: true });
    }
  });

  it("does not read the file when the destination already exists", async () => {
    const first = await extract({ path: "Prefabs/Guerilla_Pants.et", addon: "ModB_BBBBBBBBBBBBBBBB", outPath: "lazy/G.et" });
    expect(first.err).toBe(false);
    const spy = vi.spyOn(PakVirtualFS.prototype, "readFile");
    try {
      const again = await extract({ path: "Prefabs/Guerilla_Pants.et", addon: "ModB_BBBBBBBBBBBBBBBB", outPath: "lazy/G.et" });
      expect(again.text).toContain("already exists");
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
