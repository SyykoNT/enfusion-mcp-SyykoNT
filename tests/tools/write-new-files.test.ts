import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../../src/config.js";
import { writeNewFiles } from "../../src/utils/write-new-files.js";
import { HELPER_SCRIPT, helper } from "../../src/watchdog/win-helper.js";
import * as safe from "../../src/utils/safe-path.js";
import { setLiveAddonCheck } from "../../src/utils/lane-acting.js";
import { registerServerConfig } from "../../src/tools/server-config.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const gate = vi.fn<() => string | undefined>();
let root: string, addon: string, outside: string, config: Config;
const output = (p: string) => ({ path: join(addon, p), content: "body" });
const write = (...paths: string[]) => writeNewFiles(config, addon, paths.map(output));
beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), "emcp-exclusive-"));
  addon = join(root, "Local"); outside = join(root, "Elsewhere");
  fs.mkdirSync(addon); fs.mkdirSync(outside);
  fs.writeFileSync(join(addon, "addon.gproj"), 'GameProject {\n ID "AddonId"\n GUID "1234567890ABCDEF"\n}\n');
  config = { profile: "a", lane: "W1", writeRoots: [addon], projectPath: root, gamePath: join(root,"game"), workbenchPath: join(root,"tools") } as Config;
  gate.mockReset();
  setLiveAddonCheck(gate);
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

it.each(["Local","AddonId","1234567890ABCDEF"])("refuses protected identity %s", async p => {
  config.protectedAddons = [p];
  await expect(write("new")).rejects.toThrow(/protected/);
  expect(fs.readdirSync(addon)).toEqual(["addon.gproj"]);
});
it("preflights all files before creating any parent", async () => {
  fs.mkdirSync(join(addon, "exists"));
  await expect(write("sub/first","exists")).rejects.toThrow(/already exists/);
  expect(fs.existsSync(join(addon,"sub"))).toBe(false);
});
it.runIf(process.platform === "win32")("refuses a differently spelled root", async () => {
  config.writeRoots = [join(root,"local")];
  await expect(write("file")).rejects.toThrow(/writeRoots/);
  expect(fs.existsSync(join(addon,"file"))).toBe(false);
});
it("refuses the resolved handler folder and an outside junction", async () => {
  const dir = join(addon,"Scripts","WorkbenchGame","EnfusionMCP");
  fs.mkdirSync(dir,{recursive:true}); fs.symlinkSync(dir, join(addon,"alias"), "junction");
  fs.symlinkSync(outside,join(addon,"away"),"junction");
  await expect(write("alias/file")).rejects.toThrow(/MCP handler folder/);
  await expect(write("away/file")).rejects.toThrow();
  expect(fs.readdirSync(outside)).toEqual([]); expect(fs.readdirSync(dir)).toEqual([]);
});
it.each(["existing","missing"])("checks a changed %s parent before mkdir", async which => {
  const p = join(addon,"parent");
  if (which === "existing") fs.mkdirSync(p);
  gate.mockReturnValueOnce(undefined).mockImplementationOnce(() => {
    if (which === "existing") fs.renameSync(p, p+"-old");
    fs.symlinkSync(outside,p,"junction");
    return undefined;
  });
  await expect(write("parent/sub/file")).rejects.toThrow();
  expect(fs.readdirSync(outside)).toEqual([]);
  expect(fs.lstatSync(p).isSymbolicLink()).toBe(true);
  if (which === "existing") expect(fs.readdirSync(p+"-old")).toEqual([]);
});
it("rechecks the live inventory before a later file", async () => {
  gate.mockImplementation(() => fs.existsSync(join(addon,"first")) ? "now open" : undefined);
  await expect(write("first","second")).rejects.toThrow(/now open[\s\S]*first: created by this call, left in place/);
  expect(fs.readFileSync(join(addon,"first"),"utf8")).toBe("body");
  expect(fs.existsSync(join(addon,"second"))).toBe(false);
});
it.each(["inventory unreadable","another Workbench has this project open"])("fails on the W1 inventory alone: %s", async why => {
  vi.spyOn(safe,"assertWritable").mockImplementation(() => {});
  gate.mockReturnValueOnce(why);
  await expect(write("alone")).rejects.toThrow(why);
  expect(fs.readdirSync(addon)).toEqual(["addon.gproj"]);
});
it("refuses without a registered inventory check", async () => {
  vi.resetModules();
  const { profileLiveWriteRefusal } = await import("../../src/utils/lane-acting.js");
  expect(profileLiveWriteRefusal(config,[addon])).toContain("not registered");
});
it("leaves a late destination untouched", async () => {
  gate.mockReturnValueOnce(undefined).mockImplementationOnce(() => {
    fs.writeFileSync(join(addon,"keep"),"other"); return undefined;
  });
  await expect(write("keep")).rejects.toThrow(/already exists/);
  expect(fs.readFileSync(join(addon,"keep"),"utf8")).toBe("other");
});
it("pins the native creation disposition and no-follow flag", () => {
  expect(HELPER_SCRIPT).toContain("const uint CREATE_NEW = 1, FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;");
  expect(HELPER_SCRIPT.match(/CreateFileW\(path,[^)]*\)/g)).toEqual([
    "CreateFileW(path, 0x40000000, 1, H.Zero, CREATE_NEW, FILE_FLAG_OPEN_REPARSE_POINT, H.Zero)",
  ]);
});
describe.runIf(process.platform === "win32")("native create boundary", () => {
  it.each(["lost reply", "parent changed"])("reports %s to the tool caller", async kind => {
    const dest = join(addon,"server.json");
    if (kind === "lost reply") {
      vi.spyOn(helper,"createFile").mockImplementation(async (p, bytes, check) => {
        check();
        fs.writeFileSync(p, bytes, {flag:"wx"});
        return {unknown:"lost reply"};
      });
    } else {
      gate.mockReturnValueOnce(undefined).mockReturnValue("parent changed");
    }
    let call!: (args: {name: string; projectPath: string}) => Promise<{isError?: boolean; content: {text: string}[]}>;
    registerServerConfig({registerTool: (_: string, __: unknown, fn: typeof call) => { call = fn; }} as unknown as McpServer, config);
    const r = await call({name:"Fixture", projectPath:addon}), text = r.content[0].text;
    expect(r.isError).toBe(true);
    if (kind === "lost reply") {
      expect(text).toContain(`\noutcome unknown: ${dest} may have been created; identity unknown`);
      expect(text).not.toMatch(/Refused|cleanup|SHA-256/i);
      expect(fs.statSync(dest).size).toBeGreaterThan(0);
    } else {
      expect(text).toContain("parent changed");
      expect(text).not.toContain("unavailable");
      expect(fs.existsSync(dest)).toBe(false);
    }
  });
  for (const kind of ["dangling junction","junction","symlink","file"]) it(`does not follow or replace a ${kind}`, async ctx => {
    const dest = join(addon,"server.json"), to = join(outside,"target");
    fs.writeFileSync(join(outside,"sentinel"),"keep");
    const before = fs.readdirSync(outside);
    expect(fs.existsSync(to)).toBe(false);
    if (kind === "file") fs.writeFileSync(dest,"keep");
    else {
      try { fs.symlinkSync(kind === "junction" ? outside : to, dest, kind === "symlink" ? "file" : "junction"); }
      catch (e) { if (kind === "symlink" && (e as NodeJS.ErrnoException).code === "EPERM") return ctx.skip("file symlinks require privilege"); throw e; }
    }
    const previous = fs.lstatSync(dest, {bigint:true});
    const r = await helper.createFile(dest,Buffer.from("new"),() => {});
    expect(r).toMatchObject({created:false, error:expect.any(String)});
    if (kind === "dangling junction" && "error" in r) console.log(`Native dangling junction: ${r.error}`);
    let call!: (args: {name: string; projectPath: string}) => Promise<{isError?: boolean}>;
    registerServerConfig({registerTool: (_: string, __: unknown, fn: typeof call) => { call = fn; }} as unknown as McpServer, config);
    expect((await call({name:"Fixture",projectPath:addon})).isError).toBe(true);
    expect(fs.readdirSync(outside)).toEqual(before);
    expect(fs.readFileSync(join(outside,"sentinel"),"utf8")).toBe("keep");
    expect(fs.lstatSync(dest,{bigint:true}).ino).toBe(previous.ino);
    expect(kind === "file" ? fs.readFileSync(dest,"utf8") : fs.readlinkSync(dest)).toBe(kind === "file" ? "keep" : kind === "junction" ? outside : to);
  });
  it("never falls back if the helper is unavailable", async () => {
    vi.spyOn(helper,"createFile").mockResolvedValue({unavailable:"cannot start"});
    await expect(write("new")).rejects.toThrow(/Refused: native writer unavailable: cannot start/);
    expect(fs.readdirSync(addon)).toEqual(["addon.gproj"]);
  });
  it.each(["partial","replaced","success mismatch"])("reports %s with the recorded identity", async which => {
    const native = helper.createFile;
    vi.spyOn(helper,"createFile").mockImplementation(async (p,_,check) => {
      const result = await native(p,Buffer.from("ab"),check);
      if (!("created" in result) || !result.created) throw Error(JSON.stringify(result));
      if (which !== "partial") { fs.renameSync(p,p+".old"); fs.writeFileSync(p,"foreign"); }
      return {...result,error:which === "success mismatch" ? null : "injected failure"};
    });
    const p = join(addon,"sub","file");
    const message = await write("sub/file").then(() => "success", e => String(e.message));
    expect(message).toContain("Write failed");
    expect(message).toContain(`folder ${join(addon,"sub")}: created by this call, left in place; written `);
    if (which === "partial") {
      expect(message).toContain(`file ${p}: created by this call, left in place; 2 bytes; SHA-256 ${createHash("sha256").update("ab").digest("hex")}; written ${fs.statSync(p,{bigint:true}).mtime.toISOString()}`);
      expect(fs.readFileSync(p,"utf8")).toBe("ab");
    } else {
      expect(message).toContain(`file ${p}: replaced; size, hash and write time unavailable`);
      expect(fs.readFileSync(p,"utf8")).toBe("foreign");
    }
  });
});
