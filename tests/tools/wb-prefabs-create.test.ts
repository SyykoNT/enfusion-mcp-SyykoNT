import { describe, it, expect, vi } from "vitest";
import { createServer, type Socket } from "node:net";
import { existsSync, mkdirSync, rmSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import { WorkbenchClient, WorkbenchError } from "../../src/workbench/client.js";
import { overridesComponent, registerWbPrefabs } from "../../src/tools/wb-prefabs.js";
import { decodeInt32LE, decodePascalString, encodePascalString } from "../../src/workbench/protocol.js";

type Result = { content: { text: string }[]; isError?: boolean };
type Call = { f: string; p: Record<string, unknown> };

function mockWorkbench(handler: (apiFunc: string, params: Record<string, unknown>) => unknown) {
  const server = createServer({ allowHalfOpen: true }, (socket: Socket) => {
    const chunks: Buffer[] = [];
    socket.on("data", (c) => chunks.push(c));
    socket.on("end", () => {
      let reply: string;
      try {
        const buf = Buffer.concat(chunks);
        let offset = decodeInt32LE(buf, 0).bytesRead;
        offset += decodePascalString(buf, offset).bytesRead;
        offset += decodePascalString(buf, offset).bytesRead;
        const { APIFunc, ...params } = JSON.parse(decodePascalString(buf, offset).value);
        reply = JSON.stringify(handler(APIFunc, params));
      } catch (e) {
        reply = JSON.stringify({ status: "error", message: `Mock Workbench failed: ${e}` });
      }
      socket.end(Buffer.concat([encodePascalString("Ok"), encodePascalString(reply)]));
    });
  });
  server.listen(0);
  const addr = server.address();
  return { port: addr && typeof addr !== "string" ? addr.port : 0, close: () => new Promise<void>((res) => server.close(() => res())) };
}

const root = mkdtempSync(join(tmpdir(), "emcp-wbpf-"));
const projects = join(root, "projects");
const addon = (dir: string, guid: string) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "addon.gproj"), `GameProject {\n ID "TestId"\n GUID "${guid}"\n}\n`);
  return dir;
};
const test1 = addon(join(projects, "TestAddon"), "1111222233334444");
const locked = addon(join(projects, "LockedAddon"), "5555666677778888");
const cached = addon(join(root, "workshop", "CachedAddon"), "9999AAAABBBBCCCC");
const bare = addon(join(projects, "BareAddon"), "DDDDEEEEFFFF0000");
mkdirSync(join(bare, "Prefabs"));
mkdirSync(join(test1, "Prefabs", "Old"), { recursive: true });
writeFileSync(join(test1, "Prefabs", "Old", "Keep.et"), "GenericEntity {\n}\n");
const outside = join(root, "outside");
mkdirSync(outside);
symlinkSync(outside, join(test1, "Linked"), "junction");

const config = {
  projectPath: projects,
  gamePath: join(root, "game"),
  workbenchPath: join(root, "tools"),
  workshopPath: join(root, "workshop"),
  protectedAddons: ["5555666677778888"],
} as Config;

const ANCESTOR = "{0123456789ABCDEF}Prefabs/Props/Test/Base_01.et";
const NEW_GUID = "FEDCBA9876543210";

type Writes = { et?: string; meta?: boolean; reply?: Record<string, unknown>; onState?: () => void };
const written = (ancestor = ANCESTOR, body = ' ID "0000000000000001"\n'): Writes => ({ et: `GenericEntity : "${ancestor}" {\n${body}}\n`, meta: true });

async function run(args: Record<string, unknown>, writes: Writes = written(), mode = "edit") {
  const calls: Call[] = [];
  const mock = mockWorkbench((f, p) => {
    calls.push({ f, p });
    if (f === "EMCP_WB_GetState") return writes.onState?.(), { status: "ok", mode };
    const file = String(p.templatePath);
    if (writes.et !== undefined) writeFileSync(file, writes.et);
    if (writes.meta) writeFileSync(`${file}.meta`, `MetaFileClass {\n Name "{${NEW_GUID}}Prefabs/X.et"\n Configurations {\n }\n}\n`);
    return writes.reply ?? { status: "ok", message: "done" };
  });
  const client = new WorkbenchClient("127.0.0.1", mock.port);
  let tool: ((a: Record<string, unknown>) => Promise<Result>) | undefined;
  registerWbPrefabs({ registerTool: (_n: string, _d: unknown, h: typeof tool) => (tool = h) } as unknown as McpServer, client, config);
  try {
    return { calls, r: await tool!(args) };
  } finally {
    await mock.close();
  }
}

const listing = (dir: string) => readdirSync(dir, { recursive: true }).map(String).sort();
const slash = (p: string) => p.replace(/\\/g, "/");

describe("wb_prefabs createTemplate target (R1)", () => {
  it("sends the absolute path inside the named addon and creates the folder before the call", async () => {
    const { calls, r } = await run({ action: "createTemplate", entityName: "Barrel1", modName: "TestAddon", templatePath: "Prefabs/New/Barrel.et" });
    const file = join(test1, "Prefabs", "New", "Barrel.et");
    expect(r.isError).toBeUndefined();
    expect(calls.map((c) => c.f)).toEqual(["EMCP_WB_GetState", "EMCP_WB_Prefabs"]);
    expect(calls[1].p).toEqual({ action: "createTemplate", entityName: "Barrel1", templatePath: slash(file) });
    expect(r.content[0].text).toContain(
      `**Template Created**\n\n- **Entity:** Barrel1\n- **Path:** ${file}\n- **GUID:** {${NEW_GUID}}\n- **Ancestor (read from the file):** ${ANCESTOR}`
    );
  });

  it("takes projectPath as the addon root", async () => {
    const { calls, r } = await run({ action: "createTemplate", entityName: "Barrel1", projectPath: test1, templatePath: "Prefabs\\ByPath\\Barrel.et" });
    expect(r.isError).toBeUndefined();
    expect(calls[1].p.templatePath).toBe(slash(join(test1, "Prefabs", "ByPath", "Barrel.et")));
  });

  it("reports no ancestor for an entity that is not a prefab instance", async () => {
    const { r } = await run({ action: "createTemplate", entityName: "Loose", modName: "TestAddon", templatePath: "Prefabs/New/Loose.et" }, { et: "GenericEntity {\n}\n", meta: true });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain("- **Ancestor (read from the file):** (none)");
  });

  it.each([
    ["../Escape.et"],
    ["Prefabs/../../Escape.et"],
    ["/Prefabs/X.et"],
    ["\\Prefabs\\X.et"],
    ["C:Prefabs/X.et"],
    ["$TestAddon:Prefabs/X.et"],
    ["Prefabs/X.conf"],
    ["Prefabs/X"],
    ["Prefabs/.et"],
    ["Prefabs/X.ET"],
    ["Prefabs/NUL.et"],
    ["Prefabs/X.et "],
    ["Prefabs /X.et"],
    ["Prefabs/X\u200b.et"],
    ["Prefabs/X\u0000.et"],
    [""],
    ["Linked/X.et"],
    ["Linked\\X.et"],
  ])("refuses templatePath %j before any NET API call and writes nothing", async (templatePath) => {
    const before = listing(root);
    const { calls, r } = await run({ action: "createTemplate", entityName: "Barrel1", modName: "TestAddon", templatePath });
    expect(r.isError).toBe(true);
    expect(calls).toEqual([]);
    expect(listing(root)).toEqual(before);
  });

  it("refuses an absolute templatePath even when it is inside the addon", async () => {
    const { calls, r } = await run({ action: "createTemplate", entityName: "Barrel1", modName: "TestAddon", templatePath: join(test1, "Prefabs", "Abs.et") });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("must be relative to the addon root");
    expect(calls).toEqual([]);
  });

  it("refuses a path through a junction that leads out of the addon", async () => {
    const { r } = await run({ action: "createTemplate", entityName: "Barrel1", modName: "TestAddon", templatePath: "Linked/X.et" });
    expect(r.content[0].text).toContain("resolves outside the addon");
    expect(readdirSync(outside)).toEqual([]);
  });
});

describe("wb_prefabs target addon (D6)", () => {
  it.each([
    [{ modName: "LockedAddon" }, "is protected (ENFUSION_PROTECTED_ADDONS)"],
    [{ projectPath: locked }, "is protected (ENFUSION_PROTECTED_ADDONS)"],
    [{ projectPath: cached }, "Refused:"],
    [{ modName: "NoSuchAddon" }, 'No addon "NoSuchAddon"'],
    [{}, "No target addon"],
    [{ projectPath: projects }, "is the projects folder, not an addon"],
  ])("refuses %j before any NET API call", async (target, reason) => {
    const before = listing(root);
    for (const action of ["createTemplate", "createChild"]) {
      const { calls, r } = await run({ action, entityName: "Barrel1", ancestor: ANCESTOR, templatePath: "Prefabs/X.et", ...target });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain(reason);
      expect(calls).toEqual([]);
    }
    expect(listing(root)).toEqual(before);
  });
});

describe("wb_prefabs never overwrites and cleans up after itself (R2)", () => {
  it.each([["Taken.et"], ["Taken.et.meta"]])("refuses when %s is already there, before any NET API call", async (existing) => {
    const dir = join(test1, "Prefabs", "Taken");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, existing), "old");
    const { calls, r } = await run({ action: "createChild", ancestor: ANCESTOR, modName: "TestAddon", templatePath: "Prefabs/Taken/Taken.et" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("already exists; wb_prefabs never overwrites");
    expect(calls).toEqual([]);
    expect(readFileSync(join(dir, existing), "utf8")).toBe("old");
  });

  it("an error reply removes no file, since it does not show which call wrote it, and names what is left", async () => {
    const file = join(test1, "Prefabs", "Fresh", "Deeper", "Barrel.et");
    const { calls, r } = await run(
      { action: "createTemplate", entityName: "Barrel1", modName: "TestAddon", templatePath: "Prefabs/Fresh/Deeper/Barrel.et" },
      { et: "made by another call", meta: true, reply: { status: "error", message: "Entity not found: Barrel1" } }
    );
    expect(calls.map((c) => c.f)).toEqual(["EMCP_WB_GetState", "EMCP_WB_Prefabs"]);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`Entity not found: Barrel1 Left ${file} and ${file}.meta in place`);
    expect(readFileSync(file, "utf8")).toBe("made by another call");
    expect(existsSync(`${file}.meta`)).toBe(true);
  });

  it.each([["Prefabs/Custom/X.et"], ["Prefabs/One/Two/X.et"]])("a failed create to %s that left nothing removes the new folders and keeps the existing empty Prefabs", async (templatePath) => {
    const { r } = await run({ action: "createChild", ancestor: ANCESTOR, modName: "BareAddon", templatePath }, { reply: { status: "error", message: "boom" } });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("boom Nothing was left on disk.");
    expect(listing(bare)).toEqual(["Prefabs", "addon.gproj"]);
  });

  it("a reply with no recognised status removes nothing and keeps the destination reserved", async () => {
    const args = { action: "createTemplate", entityName: "Barrel1", modName: "TestAddon", templatePath: "Prefabs/Odd/Barrel.et" };
    const { r } = await run(args, { reply: {} });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("so nothing was removed");
    const again = await run(args, written());
    expect(again.r.content[0].text).toContain("an earlier one has an unknown outcome");
    expect(again.calls).toEqual([]);
  });

  it("an error reply whose message is not text removes nothing", async () => {
    const file = join(test1, "Prefabs", "OddMsg", "Barrel.et");
    const { r } = await run(
      { action: "createTemplate", entityName: "Barrel1", modName: "TestAddon", templatePath: "Prefabs/OddMsg/Barrel.et" },
      { et: "theirs", meta: true, reply: { status: "error", message: { toString: 0 } } }
    );
    expect(r.isError).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("theirs");
    expect(existsSync(`${file}.meta`)).toBe(true);
  });

  it("an ordinary failure before an ok reply removes nothing", async () => {
    const file = join(test1, "Prefabs", "Plain", "Barrel.et");
    const spy = vi.spyOn(WorkbenchClient.prototype, "call").mockImplementation(async () => {
      writeFileSync(file, "theirs");
      throw new Error("socket closed");
    });
    try {
      const { r } = await run({ action: "createTemplate", entityName: "Barrel1", modName: "TestAddon", templatePath: "Prefabs/Plain/Barrel.et" });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain("so nothing was removed");
      expect(readFileSync(file, "utf8")).toBe("theirs");
    } finally {
      spy.mockRestore();
    }
  });

  it("a link that leads nowhere, made during the mode check, is refused before the create is sent", async () => {
    const { calls, r } = await run(
      { action: "createTemplate", entityName: "Barrel1", modName: "TestAddon", templatePath: "Prefabs/Dangling/Barrel.et" },
      { ...written(), onState: () => symlinkSync(join(root, "nowhere"), join(test1, "Prefabs", "Dangling"), "junction") }
    );
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("leads nowhere");
    expect(calls.map((c) => c.f)).toEqual(["EMCP_WB_GetState"]);
  });

  it.skipIf(process.platform !== "win32")("a local failure before the create is sent does not keep the destination reserved", async () => {
    const blocker = join(test1, "Prefabs", "Blocked");
    writeFileSync(blocker, "a file where the folder goes");
    const args = { action: "createTemplate", entityName: "Barrel1", modName: "TestAddon", templatePath: "Prefabs/Blocked/Barrel.et" };
    const first = await run(args);
    expect(first.r.isError).toBe(true);
    expect(first.calls.map((c) => c.f)).toEqual(["EMCP_WB_GetState"]);
    rmSync(blocker);
    const again = await run(args);
    expect(again.r.isError).toBeUndefined();
  });

  it("refuses a destination inside a forbidden folder of the addon before any NET API call", async () => {
    vi.stubEnv("ENFUSION_FORBIDDEN_DIRS", join(test1, "Prefabs", "Kept"));
    try {
      const { calls, r } = await run({ action: "createTemplate", entityName: "Barrel1", modName: "TestAddon", templatePath: "Prefabs/Kept/Barrel.et" });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain("Refused:");
      expect(calls).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("a create that never reached Workbench removes the empty folders it made", async () => {
    const before = listing(test1);
    const spy = vi.spyOn(WorkbenchClient.prototype, "call").mockImplementation(async () => {
      throw new WorkbenchError("connection refused", "CONNECTION_REFUSED");
    });
    try {
      const { r } = await run({ action: "createTemplate", entityName: "Barrel1", modName: "TestAddon", templatePath: "Prefabs/Gone/Deep/Barrel.et" });
      expect(r.isError).toBe(true);
      expect(listing(test1)).toEqual(before);
    } finally {
      spy.mockRestore();
    }
  });

  it("a junction made out of the addon during the mode check is refused before the create is sent", async () => {
    const away = join(root, "away");
    mkdirSync(away);
    const { calls, r } = await run(
      { action: "createTemplate", entityName: "Barrel1", modName: "TestAddon", templatePath: "Prefabs/Swapped/Barrel.et" },
      { ...written(), onState: () => symlinkSync(away, join(test1, "Prefabs", "Swapped"), "junction") }
    );
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("resolves outside the addon");
    expect(calls.map((c) => c.f)).toEqual(["EMCP_WB_GetState"]);
    expect(readdirSync(away)).toEqual([]);
  });

  it("a file another writer makes during the mode check is not taken: no create is sent", async () => {
    const file = join(test1, "Prefabs", "Taken2", "Barrel.et");
    const { calls, r } = await run(
      { action: "createTemplate", entityName: "Barrel1", modName: "TestAddon", templatePath: "Prefabs/Taken2/Barrel.et" },
      { ...written(), onState: () => (mkdirSync(join(test1, "Prefabs", "Taken2"), { recursive: true }), writeFileSync(file, "theirs")) }
    );
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("already exists");
    expect(calls.map((c) => c.f)).toEqual(["EMCP_WB_GetState"]);
    expect(readFileSync(file, "utf8")).toBe("theirs");
  });

  it("a timeout removes nothing and says to check the path before a retry", async () => {
    const file = join(test1, "Prefabs", "Slow", "Barrel.et");
    const spy = vi.spyOn(WorkbenchClient.prototype, "call").mockImplementation(async () => {
      writeFileSync(`${file}.meta`, "partial");
      throw new WorkbenchError('Workbench call "EMCP_WB_Prefabs" timed out after 10000ms', "TIMEOUT");
    });
    try {
      const { calls, r } = await run({ action: "createTemplate", entityName: "Barrel1", modName: "TestAddon", templatePath: "Prefabs/Slow/Barrel.et" });
      expect(calls.map((c) => c.f)).toEqual(["EMCP_WB_GetState"]);
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain(`timed out after 10000ms\nWorkbench may still finish the create, so nothing was removed. Check ${file} and its .meta before you retry.`);
      expect(readFileSync(`${file}.meta`, "utf8")).toBe("partial");
    } finally {
      spy.mockRestore();
    }
  });

  it("a second create of the same destination is refused while the first runs, and never removes its files", async () => {
    const file = join(test1, "Prefabs", "Race", "Barrel.et");
    const args = { action: "createTemplate", entityName: "Barrel1", modName: "TestAddon", templatePath: "Prefabs/Race/Barrel.et" };
    const [a, b] = await Promise.all([run(args), run(args, { meta: true, reply: { status: "error", message: "boom" } })]);
    expect(a.r.isError).toBeUndefined();
    expect(b.r.isError).toBe(true);
    expect(b.r.content[0].text).toContain("another call is creating");
    expect(b.calls).toEqual([]);
    expect(existsSync(file) && existsSync(`${file}.meta`)).toBe(true);
  });

  it("a connection lost after the request was sent removes nothing", async () => {
    const file = join(test1, "Prefabs", "Reset", "Barrel.et");
    const spy = vi.spyOn(WorkbenchClient.prototype, "call").mockImplementation(async () => {
      writeFileSync(file, "made by someone");
      throw new WorkbenchError("Failed to decode response: read ECONNRESET", "PROTOCOL_ERROR");
    });
    try {
      const { r } = await run({ action: "createTemplate", entityName: "Barrel1", modName: "TestAddon", templatePath: "Prefabs/Reset/Barrel.et" });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain("so nothing was removed");
      expect(readFileSync(file, "utf8")).toBe("made by someone");
    } finally {
      spy.mockRestore();
    }
  });

  it("an error that does not prove Workbench ran this request removes nothing", async () => {
    const file = join(test1, "Prefabs", "Bare", "Barrel.et");
    const spy = vi.spyOn(WorkbenchClient.prototype, "call").mockImplementation(async () => {
      writeFileSync(file, "made by someone");
      throw Object.assign(new WorkbenchError("Workbench answered Ok with no payload", "API_ERROR"), { bareOk: true });
    });
    try {
      const { r } = await run({ action: "createTemplate", entityName: "Barrel1", modName: "TestAddon", templatePath: "Prefabs/Bare/Barrel.et" });
      expect(r.content[0].text).toContain("so nothing was removed");
      expect(readFileSync(file, "utf8")).toBe("made by someone");
    } finally {
      spy.mockRestore();
    }
  });

  it("after a timeout the destination stays reserved, so a retry cannot take the late files for its own", async () => {
    const spy = vi.spyOn(WorkbenchClient.prototype, "call").mockImplementation(async () => {
      throw new WorkbenchError("timed out", "TIMEOUT");
    });
    const args = { action: "createTemplate", entityName: "Barrel1", modName: "TestAddon", templatePath: "Prefabs/Late/Barrel.et" };
    try {
      await run(args);
    } finally {
      spy.mockRestore();
    }
    const again = await run(args, { meta: true, reply: { status: "error", message: "Entity not found" } });
    expect(again.r.content[0].text).toContain("an earlier one has an unknown outcome");
    expect(again.r.content[0].text).toContain("use another file name, or restart the MCP server");
    expect(again.calls).toEqual([]);
  });

  it("a failed create in an existing folder keeps the folder and its other files", async () => {
    const before = listing(test1);
    const { r } = await run(
      { action: "createChild", ancestor: ANCESTOR, modName: "TestAddon", templatePath: "Prefabs/Old/Child.et" },
      { reply: { status: "error", message: "boom" } }
    );
    expect(r.isError).toBe(true);
    expect(listing(test1)).toEqual(before);
    expect(existsSync(join(test1, "Prefabs", "Old", "Keep.et"))).toBe(true);
  });

  it("an ok reply with no .et on disk is an error and the orphan .meta is removed", async () => {
    const before = listing(test1);
    const { r } = await run({ action: "createTemplate", entityName: "Barrel1", modName: "TestAddon", templatePath: "Prefabs/Orphan/Barrel.et" }, { meta: true });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Workbench answered ok, but");
    expect(r.content[0].text).toContain("Barrel.et is not on disk.");
    expect(listing(test1)).toEqual(before);
  });

  it("refuses without a world and makes no folder", async () => {
    const before = listing(test1);
    const { calls, r } = await run({ action: "createChild", ancestor: ANCESTOR, modName: "TestAddon", templatePath: "Prefabs/NoWorld/Child.et" }, written(), "no_world");
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Cannot create child prefab: no world is open in the World Editor");
    expect(calls.map((c) => c.f)).toEqual(["EMCP_WB_GetState"]);
    expect(listing(test1)).toEqual(before);
  });
});

describe("wb_prefabs createChild (D5)", () => {
  it("sends the ancestor and the absolute path, and names path, GUID, ancestor and overrides", async () => {
    const { calls, r } = await run({ action: "createChild", ancestor: ANCESTOR, modName: "TestAddon", templatePath: "Prefabs/Kids/Child.et" });
    const file = join(test1, "Prefabs", "Kids", "Child.et");
    expect(calls[1]).toEqual({ f: "EMCP_WB_Prefabs", p: { action: "createChild", ancestor: ANCESTOR, templatePath: slash(file) } });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain(
      `**Child Prefab Created**\n\n- **Path:** ${file}\n- **GUID:** {${NEW_GUID}}\n- **Ancestor (read from the file):** ${ANCESTOR}\n- **Overrides:** none\n` +
        "- **Note:** the World Editor may now show unsaved changes from the temporary entity this call placed and deleted; wb_save or discarding the world's changes clears them."
    );
  });

  it("accepts the ancestor GUID in another letter case", async () => {
    const { r } = await run({ action: "createChild", ancestor: ANCESTOR, modName: "TestAddon", templatePath: "Prefabs/Kids/Lower.et" }, written(ANCESTOR.toLowerCase()));
    expect(r.isError).toBeUndefined();
  });

  it("lists what the written child sets beyond its ID", async () => {
    const { r } = await run({ action: "createChild", ancestor: ANCESTOR, modName: "TestAddon", templatePath: "Prefabs/Kids/Coords.et" }, written(ANCESTOR, ' ID "0000000000000002"\n coords 0 0 0\n'));
    expect(r.content[0].text).toContain("- **Overrides:** coords 0 0 0");
  });

  it.each([
    ["another ancestor GUID", written("{1111111111111111}Prefabs/Props/Test/Base_01.et"), "references {1111111111111111}Prefabs/Props/Test/Base_01.et, not the requested"],
    ["no ancestor", { et: "GenericEntity {\n}\n", meta: true }, "references no ancestor, not the requested"],
  ])("is an error when the written file has %s, and removes it", async (_c, writes, reason) => {
    const before = listing(test1);
    const { r } = await run({ action: "createChild", ancestor: ANCESTOR, modName: "TestAddon", templatePath: "Prefabs/Wrong/Child.et" }, writes as Writes);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(reason);
    expect(listing(test1)).toEqual(before);
  });

  it.each([[undefined], [""], ["Prefabs/Props/Test/Base_01.et"], ["{0123456789ABCDE}Prefabs/X.et"], ["{0123456789ABCDEF}Prefabs/X.conf"], ["{0123456789ABCDEF}"]])(
    "refuses ancestor %j before any NET API call",
    async (ancestor) => {
      const { calls, r } = await run({ action: "createChild", ancestor, modName: "TestAddon", templatePath: "Prefabs/Kids/Bad.et" });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain("`ancestor` must be a prefab as {GUID}path ending in .et");
      expect(calls).toEqual([]);
    }
  );

  it("createTemplate without entityName is refused before any NET API call", async () => {
    const { calls, r } = await run({ action: "createTemplate", modName: "TestAddon", templatePath: "Prefabs/Kids/NoName.et" });
    expect(r.content[0].text).toBe("Error: `entityName` is required for createTemplate.");
    expect(calls).toEqual([]);
  });
});

describe("EMCP_WB_Prefabs handler (R3, R4)", () => {
  const src = readFileSync(fileURLToPath(new URL("../../mod/Scripts/WorkbenchGame/EnfusionMCP/EMCP_WB_Prefabs.c", import.meta.url)), "utf8");
  const branch = (name: string) => src.slice(src.indexOf(`req.action == "${name}"`), src.indexOf("else if", src.indexOf(`req.action == "${name}"`)));

  it("has no FileIO call and no BOM", () => {
    expect(src).not.toContain("FileIO");
    expect(src.charCodeAt(0)).not.toBe(0xfeff);
  });

  it("createTemplate creates no entity; createChild deletes the one it creates on every path", () => {
    expect(branch("createTemplate")).not.toContain("CreateEntity(");
    const child = branch("createChild");
    expect(child.match(/CreateEntity\(/g)).toHaveLength(1);
    expect(child).toMatch(/if \(tempSrc\)\s*\{[^}]*DeleteEntity\(tempSrc\)[^}]*\}\s*api\.EndEntityAction\(\);/);
  });
});

const CHILD = `GenericEntity : "${ANCESTOR}" {\n ID "0000000000000001"\n}`;
const TEMPLATE = `GenericEntity : "${ANCESTOR}" {\n ID "0000000000000001"\n components {\n  RigidBody "{1111222233334444}" {\n   SimState Collision\n  }\n }\n coords 1 2 3\n}`;
const EDIT_GUID = "0A1B2C3D4E5F6071";

function prefab(name: string, text: string, meta = true) {
  const file = join(test1, "Prefabs", "Edit", name);
  mkdirSync(join(test1, "Prefabs", "Edit"), { recursive: true });
  writeFileSync(file, text);
  if (meta) writeFileSync(`${file}.meta`, `MetaFileClass {\n Name "{${EDIT_GUID}}Prefabs/Edit/${name}"\n}\n`);
  return file;
}

async function runSet(args: Record<string, unknown>, file: string, after: string | undefined, reply: Record<string, unknown> = { status: "ok", oldValue: "old", newValue: "new" }, mode = "edit", loaded = file) {
  const calls: Call[] = [];
  const mock = mockWorkbench((f, p) => {
    calls.push({ f, p });
    if (f === "EMCP_WB_GetState") return { status: "ok", mode };
    if (p.action === "resolvePrefabFile") return { status: "ok", file: loaded };
    if (after !== undefined) writeFileSync(file, after);
    return reply;
  });
  const client = new WorkbenchClient("127.0.0.1", mock.port);
  let tool: ((a: Record<string, unknown>) => Promise<Result>) | undefined;
  registerWbPrefabs({ registerTool: (_n: string, _d: unknown, h: typeof tool) => (tool = h) } as unknown as McpServer, client, config);
  try {
    return { calls, r: await tool!({ action: "setValue", modName: "TestAddon", ...args }) };
  } finally {
    await mock.close();
  }
}

describe("wb_prefabs setValue", () => {
  it("sets a root value: sends the resource from the .meta and replies with old, new and the changed line", async () => {
    const file = prefab("Root.et", CHILD);
    const after = CHILD.replace("\n}", "\n coords 11 22 33\n}");
    const { calls, r } = await runSet({ prefabPath: "Prefabs/Edit/Root.et", propertyKey: "coords", value: "11 22 33" }, file, after, { status: "ok", oldValue: "-0.3 2.881 1.839", newValue: "11 22 33" });
    expect(r.isError).toBeUndefined();
    expect(calls.map((c) => c.f)).toEqual(["EMCP_WB_GetState", "EMCP_WB_Prefabs", "EMCP_WB_Prefabs"]);
    expect(calls[2].p).toEqual({ action: "setValue", resource: `{${EDIT_GUID}}Prefabs/Edit/Root.et`, componentClass: "", propertyKey: "coords", value: "11 22 33" });
    expect(r.content[0].text).toContain(
      `**Prefab Value Set**\n\n- **Path:** ${file}\n- **Resource:** {${EDIT_GUID}}Prefabs/Edit/Root.et\n- **Property:** coords\n` +
        "- **Old value:** -0.3 2.881 1.839\n- **New value (read back after reload):** 11 22 33\n- **Changed lines on disk:**\n```\n+  coords 11 22 33\n```"
    );
  });

  it("sets a value on a component the file overrides and shows the changed lines", async () => {
    const file = prefab("Comp.et", TEMPLATE);
    const after = TEMPLATE.replace("   SimState Collision", "   Mass 42.5\n   SimState Collision");
    const { calls, r } = await runSet({ prefabPath: "Prefabs\\Edit\\Comp.et", componentClass: "RigidBody", propertyKey: "Mass", value: "42.5" }, file, after, { status: "ok", oldValue: "1", newValue: "42.5" });
    expect(r.isError).toBeUndefined();
    expect(calls[2].p).toEqual({ action: "setValue", resource: `{${EDIT_GUID}}Prefabs/Edit/Comp.et`, componentClass: "RigidBody", propertyKey: "Mass", value: "42.5" });
    expect(r.content[0].text).toContain("- **Property:** RigidBody.Mass\n- **Old value:** 1\n- **New value (read back after reload):** 42.5\n- **Changed lines on disk:**\n```\n+    Mass 42.5\n```");
  });

  it("is refused unsent when Workbench reads another copy of the addon", async () => {
    const file = prefab("Copy.et", TEMPLATE);
    const other = join(root, "OtherCopy", "Copy.et");
    const { calls, r } = await runSet({ prefabPath: "Prefabs/Edit/Copy.et", propertyKey: "coords", value: "4 5 6" }, file, "changed", undefined, "edit", other);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`from ${other}, not from ${file}`);
    expect(calls.some((c) => c.p.action === "setValue")).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(TEMPLATE);
  });

  it("shows a changed line as old and new", async () => {
    const file = prefab("Change.et", TEMPLATE);
    const { r } = await runSet({ prefabPath: "Prefabs/Edit/Change.et", propertyKey: "coords", value: "4 5 6" }, file, TEMPLATE.replace("coords 1 2 3", "coords 4 5 6"));
    expect(r.content[0].text).toContain("```\n-  coords 1 2 3\n+  coords 4 5 6\n```");
  });

  it("runs with no world open", async () => {
    const file = prefab("NoWorld.et", CHILD);
    const { r } = await runSet({ prefabPath: "Prefabs/Edit/NoWorld.et", propertyKey: "coords", value: "1 1 1" }, file, CHILD.replace("\n}", "\n coords 1 1 1\n}"), undefined, "no_world");
    expect(r.isError).toBeUndefined();
  });

  it("an ok save that leaves the file unchanged is an error and claims no save", async () => {
    const file = prefab("Same.et", TEMPLATE);
    const { r } = await runSet({ prefabPath: "Prefabs/Edit/Same.et", propertyKey: "coords", value: "1 2 3" }, file, undefined, { status: "ok", oldValue: "1 2 3", newValue: "1 2 3" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`but ${file} did not change on disk`);
    expect(r.content[0].text).not.toContain("Prefab Value Set");
  });

  it("a handler error says whether the file changed", async () => {
    const file = prefab("Err.et", TEMPLATE);
    const { r } = await runSet({ prefabPath: "Prefabs/Edit/Err.et", propertyKey: "coords", value: "x" }, file, undefined, { status: "error", message: "Value 'x' is not three numbers 'x y z' (coords is a vector)" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`Value 'x' is not three numbers 'x y z' (coords is a vector)\n${file} is unchanged.`);
  });

  it("a timeout says Workbench may still save and to check the file", async () => {
    const file = prefab("Slow.et", CHILD);
    const spy = vi.spyOn(WorkbenchClient.prototype, "call").mockImplementation(async (_f, p) => {
      if ((p as { action?: string })?.action === "resolvePrefabFile") return { status: "ok", file };
      throw new WorkbenchError('Workbench call "EMCP_WB_Prefabs" timed out after 10000ms', "TIMEOUT");
    });
    try {
      const { r } = await runSet({ prefabPath: "Prefabs/Edit/Slow.et", propertyKey: "coords", value: "1 1 1" }, file, undefined);
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain(`Workbench may still save the prefab. Check ${file} before you retry.`);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("wb_prefabs setValue refusals", () => {
  it.each([
    ["the file holds no components block (spike case R1B)", CHILD],
    ["the file overrides another component", TEMPLATE.replace("RigidBody", "MeshObject")],
    ["the class appears only deeper than a component", TEMPLATE.replace("   SimState Collision", '   RigidBody "{5555666677778888}" {\n   }').replace('RigidBody "{', 'MeshObject "{')],
  ])("refuses an inherited component before any NET API call when %s", async (_c, text) => {
    const file = prefab("Inherited.et", text);
    const { calls, r } = await runSet({ prefabPath: "Prefabs/Edit/Inherited.et", componentClass: "RigidBody", propertyKey: "Mass", value: "42.5" }, file, "changed");
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("does not override the RigidBody component");
    expect(r.content[0].text).toContain("The prefab must override the component first");
    expect(calls).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe(text);
  });

  it("refuses an unsupported type with the handler's reason and leaves the file", async () => {
    const file = prefab("Flags.et", TEMPLATE);
    const message = "Property Flags has a type setValue does not set (DataVarType 4); supported: scalar, integer or enum, boolean, string, resource name, vector3. Nothing was set.";
    const { r } = await runSet({ prefabPath: "Prefabs/Edit/Flags.et", propertyKey: "Flags", value: "1" }, file, undefined, { status: "error", message });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`${message}\n${file} is unchanged.`);
  });

  it("reports a mock write exception and leaves the prefab unchanged", async () => {
    const file = prefab("WriteError.et", TEMPLATE);
    const before = listing(root);
    const { calls, r } = await runSet(
      { prefabPath: "Prefabs/Edit/WriteError.et", propertyKey: "coords", value: "1 1 1" },
      join(root, "missing-folder", "WriteError.et"),
      "changed", undefined, "edit", file,
    );
    expect(calls.map((c) => c.f)).toEqual(["EMCP_WB_GetState", "EMCP_WB_Prefabs", "EMCP_WB_Prefabs"]);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Mock Workbench failed: Error: ENOENT:");
    expect(r.content[0].text).toContain(`${file} is unchanged.`);
    expect(listing(root)).toEqual(before);
    expect(readFileSync(file, "utf8")).toBe(TEMPLATE);
  });

  it.each([
    [{ modName: "LockedAddon" }, "is protected (ENFUSION_PROTECTED_ADDONS)"],
    [{ modName: undefined, projectPath: cached }, "Refused:"],
    [{ prefabPath: "../Escape.et" }, "Path traversal not allowed"],
    [{ prefabPath: "Prefabs/../../Escape.et" }, "Path traversal not allowed"],
    [{ prefabPath: "$TestAddon:Prefabs/Edit/Target.et" }, "must be relative to the addon root"],
    [{ prefabPath: join(test1, "Prefabs", "Edit", "Target.et") }, "must be relative to the addon root"],
    [{ prefabPath: "Linked/X.et" }, "resolves outside the addon"],
    [{ prefabPath: "Prefabs/Edit/Missing.et" }, "Missing.et does not exist"],
    [{ prefabPath: "Prefabs/Edit/NoMeta.et" }, "NoMeta.et.meta does not exist"],
    [{ prefabPath: "Prefabs/Edit/Target.conf" }, "prefabPath must name a .et file"],
    [{ propertyKey: "" }, "`propertyKey` must be one property name"],
    [{ propertyKey: "a.b" }, "`propertyKey` must be one property name"],
    [{ componentClass: "Rigid Body" }, "`componentClass` must be one component class name"],
    [{ value: undefined }, "`value` is required for setValue"],
  ])("refuses %j before any NET API call", async (over, reason) => {
    const file = prefab("Target.et", TEMPLATE);
    prefab("NoMeta.et", TEMPLATE, false);
    const before = listing(root);
    const { calls, r } = await runSet({ prefabPath: "Prefabs/Edit/Target.et", propertyKey: "coords", value: "1 1 1", ...over }, file, "changed");
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(reason);
    expect(calls).toEqual([]);
    expect(listing(root)).toEqual(before);
    expect(readFileSync(file, "utf8")).toBe(TEMPLATE);
  });

  it("refuses in play mode after the mode check and sends no setValue", async () => {
    const file = prefab("Play.et", TEMPLATE);
    const { calls, r } = await runSet({ prefabPath: "Prefabs/Edit/Play.et", propertyKey: "coords", value: "1 1 1" }, file, "changed", undefined, "play");
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Cannot set a prefab value: Workbench is in play mode");
    expect(calls.map((c) => c.f)).toEqual(["EMCP_WB_GetState"]);
    expect(readFileSync(file, "utf8")).toBe(TEMPLATE);
  });
});

describe("EMCP_WB_Prefabs setValue handler", () => {
  const src = readFileSync(fileURLToPath(new URL("../../mod/Scripts/WorkbenchGame/EnfusionMCP/EMCP_WB_Prefabs.c", import.meta.url)), "utf8").replace(/\r\n/g, "\n");
  const body = (name: string) => src.slice(src.indexOf(`static ${name}`), src.indexOf("//---", src.indexOf(`static ${name}`)));

  it("refuses an inherited component and an unsupported type before any Set, then saves in place and reloads", () => {
    const setValue = body("void SetValue(");
    const order = ["ancComp == target", "SetTyped(target", "BaseContainerTools.SaveContainer(root, req.resource)", "Resource res2 = BaseContainerTools.LoadContainer(req.resource)"].map((s) => setValue.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(setValue).not.toMatch(/\.Set\(/);
  });

  it("sets only scalar, integer, boolean, string, resource name and vector3", () => {
    const setTyped = body("string SetTyped(");
    expect([...setTyped.matchAll(/varType == DataVarType\.(\w+)/g)].map((m) => m[1])).toEqual(["SCALAR", "INTEGER", "BOOLEAN", "STRING", "RESOURCE_NAME", "VECTOR3"]);
    expect(setTyped).toMatch(/else\s*\{\s*int typeNum = varType;\s*return "Property /);
  });

  it("runs before the World Editor check, so it needs no world", () => {
    expect(src.indexOf('req.action == "setValue"')).toBeLessThan(src.indexOf("Workbench.GetModule(WorldEditor)"));
  });
});

describe("overridesComponent", () => {
  it.each([
    [TEMPLATE, "RigidBody", true],
    [TEMPLATE, "MeshObject", false],
    [CHILD, "RigidBody", false],
    [TEMPLATE.replace(/\n/g, "\r\n"), "RigidBody", true],
    [TEMPLATE, "Rigid", false],
    [`GenericEntity {\n components {\n  MeshObject "{1}" {\n   Object "{2}RigidBody.xob"\n  }\n  RigidBody "{3}" {\n  }\n }\n}`, "RigidBody", true],
    [`GenericEntity {\n Other {\n  RigidBody "{3}" {\n  }\n }\n}`, "RigidBody", false],
  ])("case %#: class %j", (text, cls, want) => {
    expect(overridesComponent(text as string, cls as string)).toBe(want);
  });
});
