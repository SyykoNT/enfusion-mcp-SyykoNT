import { afterAll, describe, it, expect, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import { metaPathFor, registerWbResources } from "../../src/tools/wb-resources.js";

const dir = mkdtempSync(join(tmpdir(), "emcp-res-"));
writeFileSync(join(dir, "addon.gproj"), 'GameProject {\n GUID "1111222233334444"\n}\n');
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const newFile = (name = "A.et") => { const f = join(dir, `${++n}_${name}`); writeFileSync(f, ""); return f; };

type Reply = { content: { text: string }[]; isError?: boolean };

const GUID = "{0123456789ABCDEF}";
const metaText = (rel: string) => `MetaFileClass {\r\n Name "${GUID}${rel}"\r\n}\r\n`;

interface Opts {
  mode?: string;
  meta?: boolean;
  reply?: Record<string, unknown>;
}

function setup(message: string, o: Opts = {}, config = { projectPath: join(tmpdir(), "emcp-res-projects") } as Config) {
  const call = vi.fn(async (_api: string, p: Record<string, unknown>) => {
    if (p.action === "register" && o.meta !== false) writeFileSync(`${String(p.path)}.meta`, metaText("Prefabs/A.et"));
    return o.reply ?? { status: "ok", message };
  });
  const mode = o.mode ?? "edit";
  const client = { state: { connected: true, mode }, probeMode: vi.fn(async () => mode), blockingDialog: vi.fn(async () => undefined), watchNote: vi.fn(async () => ""), call };
  let h!: (a: Record<string, unknown>) => Promise<Reply>;
  let description = "";
  registerWbResources({ registerTool: (_n: string, d: { description: string }, f: typeof h) => { h = f; description = d.description; } } as unknown as McpServer, client as never, config);
  return Object.assign(h, { call, description });
}

describe("wb_resources image registration", () => {
  it.each(["pNg", "tGA", "TiF", "tIfF", "DDs", "ent"])("uses the right meta for .%s", (ext) => {
    const stem = join(dir, "Image");
    expect(metaPathFor(`${stem}.${ext}`)).toBe(ext === "ent" ? `${stem}.ent.meta` : `${stem}.edds.meta`);
  });

  it("I23 reports the image meta and GUID, and refuses a second register", async () => {
    const f = newFile("A.png");
    const meta = f.replace(/\.png$/, ".edds.meta");
    const h = setup("done");
    h.call.mockImplementationOnce(async () => {
      writeFileSync(meta, metaText("Textures/A.edds"));
      return { status: "ok", message: "done" };
    });
    const r = await h({ action: "register", path: f });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain(`Written: ${meta}, GUID ${GUID}`);
    const again = await h({ action: "register", path: f });
    expect(again.isError).toBe(true);
    expect(again.content[0].text).toContain(`already has a .meta (${meta})`);
    expect(h.call).toHaveBeenCalledTimes(1);
  });

  it("I19 refuses a sibling source and also honors a legacy source meta", async () => {
    const png = newFile("A.png");
    const tga = png.replace(/\.png$/, ".tga");
    const meta = png.replace(/\.png$/, ".edds.meta");
    writeFileSync(tga, "");
    writeFileSync(meta, metaText("Textures/A.edds"));
    const h = setup("done");
    for (const [path, existing] of [[tga, meta], [newFile("Legacy.png"), ""]]) {
      if (!existing) writeFileSync(`${path}.meta`, "");
      const r = await h({ action: "register", path });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain(`already has a .meta (${existing || `${path}.meta`}); another source may own it`);
    }
    expect(h.call).not.toHaveBeenCalled();
  });
});

describe("wb_resources rebuild", () => {
  it("says the rebuild was requested and that the result is only in console.log, once", async () => {
    const msg = "Rebuild requested for: Prefabs/A.et. Workbench reports the result only in console.log.";
    const text = (await setup(msg)({ action: "rebuild", path: "Prefabs/A.et" })).content[0].text;
    expect(text).toContain("**Rebuild requested for: Prefabs/A.et. Workbench reports the result only in console.log.**");
    expect(text).not.toMatch(/Rebuilt/);
    expect(text.split("only in console.log").length).toBe(2);
  });

  it("register still shows the handler message", async () => {
    const f = newFile();
    const r = await setup("done")({ action: "register", path: f });
    expect(r.content[0].text).toContain(`**Registered resource: ${f}**\n\nWritten: ${f}.meta, GUID ${GUID}\n\ndone`);
  });

  it("register reports a false return from RegisterResourceFile as a failure, not as registered", async () => {
    const f = newFile();
    const r = await setup(`RegisterResourceFile returned false for: ${f}`)({ action: "register", path: f });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`**Not registered: ${f}**`);
    expect(r.content[0].text).not.toMatch(/Registered resource/);
  });

  it("open reports a false return from SetOpenedResource as a failure, not as opened", async () => {
    const r = await setup("SetOpenedResource returned false for: Prefabs/A.et")({ action: "open", path: "Prefabs/A.et" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("**Not opened: Prefabs/A.et**");
    expect(r.content[0].text).not.toMatch(/Opened resource/);
  });

  it("a success whose path contains 'returned false' stays a success for register and open", async () => {
    const f = newFile("returned false.et");
    const reg = await setup(`Resource registered: ${f}`)({ action: "register", path: f });
    expect(reg.isError).toBeUndefined();
    expect(reg.content[0].text).toContain(`**Registered resource: ${f}**`);
    const open = await setup("Opened resource: Prefabs/returned false.et")({ action: "open", path: "Prefabs/returned false.et" });
    expect(open.isError).toBeUndefined();
    expect(open.content[0].text).toContain("**Opened resource: Prefabs/returned false.et**");
  });
});

describe("wb_resources register refuses a bad path before Workbench is called", () => {
  const refused = async (path: string, why: RegExp) => {
    const h = setup("done");
    const r = await h({ action: "register", path });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`**Not registered: ${path}**`);
    expect(r.content[0].text).toMatch(why);
    expect(h.call).not.toHaveBeenCalled();
  };

  it("a relative path", async () => {
    newFile("Rel.et");
    await refused("Prefabs/A.et", /not absolute/);
  });

  it("a file that does not exist", async () => {
    await refused(join(dir, "missing.et"), /does not exist/);
  });

  it("a file whose .meta exists", async () => {
    const f = newFile("Meta.et");
    writeFileSync(`${f}.meta`, "");
    await refused(f, /already has a .meta/);
  });

  it("a new absolute file calls Workbench as before", async () => {
    const h = setup("done");
    const f = newFile();
    expect((await h({ action: "register", path: f })).isError).toBeUndefined();
    expect(h.call).toHaveBeenCalledWith("EMCP_WB_Resources", { action: "register", path: f });
  });

  it("the description says what is refused", () => {
    expect(setup("").description).toMatch(/absolute path of a file that exists on disk and has no .meta yet/);
  });

  it("the other actions take any path", async () => {
    const h = setup("done");
    await h({ action: "open", path: "Prefabs/A.et" });
    expect(h.call).toHaveBeenCalledTimes(1);
  });
});

describe("wb_resources register goes through the write guard", () => {
  it("refuses a file in a protected addon and a file in no addon, before Workbench is called", async () => {
    const prot = mkdtempSync(join(tmpdir(), "emcp-res-prot-"));
    writeFileSync(join(prot, "addon.gproj"), 'GameProject {\n GUID "ABCDEF0123456789"\n}\n');
    mkdirSync(join(prot, "Textures"));
    const badge = join(prot, "Textures", "Badge.png");
    writeFileSync(badge, "");
    const loose = mkdtempSync(join(tmpdir(), "emcp-res-loose-"));
    writeFileSync(join(loose, "A.et"), "");
    const h = setup("done", {}, { projectPath: join(tmpdir(), "emcp-res-projects"), protectedAddons: ["ABCDEF0123456789"] } as Config);
    for (const [path, why] of [[badge, "ENFUSION_PROTECTED_ADDONS"], [join(loose, "A.et"), "no .gproj"]]) {
      const r = await h({ action: "register", path });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain(why);
    }
    expect(h.call).not.toHaveBeenCalled();
    rmSync(prot, { recursive: true, force: true });
    rmSync(loose, { recursive: true, force: true });
  });
});

describe("wb_resources register and rebuild with only the project open", () => {
  it("register with no world calls the handler and names the .meta and its GUID", async () => {
    const h = setup("Resource registered", { mode: "no_world" });
    const f = newFile();
    const r = await h({ action: "register", path: f });
    expect(r.isError).toBeUndefined();
    expect(h.call).toHaveBeenCalledWith("EMCP_WB_Resources", { action: "register", path: f });
    expect(r.content[0].text).toContain(`Written: ${f}.meta, GUID ${GUID}`);
  });

  it("register answered ok with no .meta on disk is an error that says so", async () => {
    const h = setup("Resource registered", { meta: false });
    const f = newFile();
    const r = await h({ action: "register", path: f });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`**Not registered: ${f}**`);
    expect(r.content[0].text).toContain(`but ${f}.meta does not exist on disk`);
    expect(r.content[0].text).not.toMatch(/Registered resource|Written:/);
  });

  it("rebuild with no world calls the handler", async () => {
    const h = setup("", { mode: "no_world" });
    const r = await h({ action: "rebuild", path: "Prefabs/A.et" });
    expect(r.isError).toBeUndefined();
    expect(h.call).toHaveBeenCalledWith("EMCP_WB_Resources", { action: "rebuild", path: "Prefabs/A.et" });
    expect(r.content[0].text).toContain("**Rebuild requested for: Prefabs/A.et. Workbench reports the result only in console.log.**");
  });

  it.each([
    ["play", /play mode/],
    ["not_running", /not running/],
    ["timeout", /did not answer within 3 s/],
    ["no_handlers", /handlers are not loaded/],
    ["stale", /can crash Workbench/],
    ["unknown", /could not read the Workbench mode/],
  ])("register and rebuild in mode %s are refused and nothing is sent", async (mode, why) => {
    for (const action of ["register", "rebuild"]) {
      const h = setup("done", { mode });
      const r = await h({ action, path: action === "register" ? newFile() : "Prefabs/A.et" });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(why);
      expect(h.call).not.toHaveBeenCalled();
    }
  });
});

describe("wb_resources getInfo", () => {
  it.each([
    "Resource not found: Prefabs/FX6/FX6_NoSuch.et",
    "Unsuported resource type: ENTResourceClass for resource: Worlds/A.ent",
  ])("status 1 (%s) is an error with the engine message on the first line", async (message) => {
    const h = setup("", { reply: { status: 1, message, resourceName: "", absolutePath: "" } });
    const r = await h({ action: "getInfo", path: "Prefabs/A.et" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text.split("\n")[0]).toBe(message);
    expect(r.content[0].text).not.toContain("**Resource Info**");
  });

  it("status 0 with no resourceName is an error", async () => {
    const r = await setup("", { reply: { status: 0, message: "" } })({ action: "getInfo", path: "Prefabs/A.et" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text.split("\n")[0]).toBe("GetResourceInfo returned status 0 with no resourceName");
  });

  it("status 0 keeps today's fields", async () => {
    const reply = { status: 0, message: "", resourceName: `${GUID}Prefabs/A.et`, absolutePath: "/abs/Prefabs/A.et", guid: GUID };
    const r = await setup("", { reply })({ action: "getInfo", path: "Prefabs/A.et" });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain("**Resource Info**\n");
    expect(r.content[0].text).toContain("- **Path:** Prefabs/A.et");
    expect(r.content[0].text).toContain(`- **GUID:** ${GUID}`);
    expect(r.content[0].text).toContain(`- **resourceName:** ${GUID}Prefabs/A.et`);
    expect(r.content[0].text).toContain("- **status:** 0");
  });
});
