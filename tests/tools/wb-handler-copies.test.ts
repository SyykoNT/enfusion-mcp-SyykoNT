import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";

const sys = vi.hoisted(() => ({ documents: "", unreadable: "", ids: [] as string[] }));
vi.mock("../../src/utils/game-paths.js", async (orig) => {
  const real = await orig<typeof import("../../src/utils/game-paths.js")>();
  return { ...real, myGamesDir: () => real.myGamesDir(sys.documents) };
});
vi.mock("../../src/utils/lane-process.js", async (orig) => {
  const real = await orig<typeof import("../../src/utils/lane-process.js")>();
  return { ...real, fileId: (p: string) => {
    if (!sys.unreadable || !p.replaceAll("\\", "/").replace(/\/$/, "").endsWith("/Dep")) return real.fileId(p);
    sys.ids.push(p);
    return undefined;
  } };
});
afterEach(() => { sys.unreadable = ""; sys.ids.length = 0; });

const { WorkbenchClient } = await import("../../src/workbench/client.js");
const { registerWbConnect } = await import("../../src/tools/wb-connect.js");
const { registerWbDiagnose } = await import("../../src/tools/wb-diagnose.js");
const { ownWorkbench, OWN_CMD } = await import("../helpers/own-workbench.js");

const bundled = fileURLToPath(new URL("../../mod/Scripts/WorkbenchGame/EnfusionMCP", import.meta.url));
const HANDLERS = join("Scripts", "WorkbenchGame", "EnfusionMCP");
const WARN = "differ from this MCP version (";
const NOT_CHECKED = "Handler copies in other addons: not checked";

const dirs: string[] = [];
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "emcp-copies-"));
  dirs.push(d);
  return d;
};
const links: string[] = [];
const junction = (target: string, at: string) => {
  mkdirSync(dirname(at), { recursive: true });
  symlinkSync(target, at, "junction");
  links.push(at);
};
afterEach(() => links.splice(0).forEach((l) => rmdirSync(l)));
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

type Copy = "none" | "same" | "stale" | "partial" | "extra" | "unreadable";
function addon(parent: string, name: string, copy: Copy) {
  const dir = join(parent, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "addon.gproj"), `GameProject {\n ID "${name}"\n GUID "${Buffer.from(name).toString("hex").padEnd(16, "0").slice(0, 16)}"\n}\n`);
  const to = join(dir, HANDLERS);
  if (copy === "none") return dir;
  if (copy === "unreadable") {
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, "a file where the folder should be");
    return dir;
  }
  cpSync(bundled, to, { recursive: true });
  if (copy === "stale") writeFileSync(join(to, "EMCP_WB_Clipboard.c"), "// old\n");
  if (copy === "partial") rmSync(join(to, "EMCP_WB_Components.c"));
  if (copy === "extra") writeFileSync(join(to, "EMCP_WB_Gone.c"), "// removed since\n");
  return dir;
}

function snapshot(dir: string, base = dir): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? snapshot(p, base) : [`${relative(base, p)}:${e.isFile() ? readFileSync(p).toString("base64") : "link"}`];
  });
}

function world() {
  const base = temp();
  sys.documents = join(base, "Redirected");
  const fallback = join(sys.documents, "My Games", "ArmaReforgerWorkbench", "addons");
  const search = join(base, "search");
  mkdirSync(fallback, { recursive: true });
  mkdirSync(search);
  const project = addon(join(base, "work"), "Proj", "same");
  const w = { base, fallback, search, project, loaded: ["ArmaReforger", "Proj"] as unknown, from: undefined as string[] | undefined, asked: [] as string[], unreadableAfterLocate: false, args: ` -addonsDir "${search}"`, config: {} as Partial<Config>, host: "127.0.0.1" };
  const make = () => {
    sys.unreadable = "";
    const client = new WorkbenchClient(w.host, 5775, { projectPath: join(base, "other"), workbenchPath: "x", ...w.config } as Config);
    ownWorkbench(client, 4321, `${OWN_CMD} -gproj "${join(w.project, "addon.gproj")}"${w.args}`);
    const listeners = vi.spyOn(client.ownerProbe, "listeners");
    client.ping = async () => true;
    const locate = (path: string) => {
      w.asked.push(path);
      if (w.unreadableAfterLocate) sys.unreadable = path;
      const name = path.split("/").filter(Boolean).pop()!;
      const roots = w.from?.map((d) => `${d.replace(/\\/g, "/")}/`) ?? ((w.loaded as string[]).includes(name) ? [path] : []);
      const root = roots.find((r) => path.includes(r));
      return root ? { status: "OK", projectName: name, projectPath: root } : { status: "ERROR", projectName: "", projectPath: "" };
    };
    client.call = (async (f: string, p: { path: string }) =>
      f === "GetLoadedProjects" ? { "Loaded Projects": w.loaded } : f === "LocateProject" ? locate(p.path) : { mode: "edit" }) as typeof client.call;
    client.diagnose = async () => ({
      host: w.host, port: 5775, workbenchExe: null, projectPath: null, defaultMod: null, bundledScripts: { path: "b", exists: true },
      standaloneAddon: { path: "s", exists: false, fileCount: 0 }, installedMods: [], netApi: "up_with_handlers",
    });
    client.worldStaleLine = async () => undefined;
    return { client, listeners };
  };
  const run = async () => {
    const replies: string[] = [];
    let probes = 0;
    for (const tool of ["wb_connect", "wb_diagnose"] as const) {
      const { client, listeners } = make();
      let h!: () => Promise<{ content: { text: string }[] }>;
      const server = { registerTool: (_n: string, _d: unknown, f: typeof h) => (h = f) } as unknown as McpServer;
      if (tool === "wb_connect") registerWbConnect(server, client);
      else registerWbDiagnose(server, client, { watchDir: join(base, "watch") }, { workbenchPort: 5775, ...w.config } as Config);
      replies.push((await h()).content[0].text);
      probes += listeners.mock.calls.length;
    }
    return { replies, probes };
  };
  return { ...w, w, run };
}

describe.skipIf(process.platform !== "win32")("handler copies loaded beside the project", () => {
  const each = async (t: ReturnType<typeof world>, check: (text: string) => void) => {
    const before = snapshot(t.base);
    for (const text of (await t.run()).replies) check(text);
    expect(snapshot(t.base)).toEqual(before);
  };
  const quiet = (text: string) => {
    expect(text).not.toContain(WARN);
    expect(text).not.toContain(NOT_CHECKED);
  };

  it("no copy anywhere gives no line", async () => {
    await each(world(), quiet);
  });

  it.each(["fallback", "search"] as const)("a loaded stale dependency in the %s folder is named in one line", async (where) => {
    const t = world();
    const dep = addon(t[where], "Dep", "stale");
    t.w.loaded = ["ArmaReforger", "Proj", "Dep"];
    await each(t, (text) => {
      expect(text.split("\n").filter((l) => l.includes(WARN))).toEqual([
        expect.stringContaining(`MCP handler scripts in ${dep}, an addon this Workbench loaded, differ from this MCP version (1 stale, 0 missing, 0 extra)`),
      ]);
    });
  });

  it.each<[Copy, string]>([["partial", "0 stale, 1 missing, 0 extra"], ["extra", "0 stale, 0 missing, 1 extra"]])("a loaded %s copy is warned about", async (copy, counts) => {
    const t = world();
    addon(t.search, "Dep", copy);
    t.w.loaded = ["Proj", "Dep"];
    await each(t, (text) => expect(text).toContain(`${WARN}${counts})`));
  });

  it("W7: two unreadable folder identities do not prove a loaded copy", async () => {
    const t = world();
    addon(t.search, "Dep", "stale");
    t.w.loaded = ["Proj", "Dep"];
    t.w.unreadableAfterLocate = true;
    const { replies, probes } = await t.run();
    for (const text of replies) {
      expect(text).toContain(NOT_CHECKED);
      expect(text).not.toContain(WARN);
    }
    expect(probes).toBe(2);
    expect(t.w.asked).toHaveLength(2);
    expect(sys.ids).toHaveLength(4);
  });

  it.each<[string, Copy, string[]]>([
    ["an identical copy", "same", ["Proj", "Dep"]],
    ["no installed handlers", "none", ["Proj", "Dep"]],
    ["an unloaded stale sibling", "stale", ["Proj"]],
  ])("%s gives no line", async (_name, copy, loaded) => {
    const t = world();
    addon(t.fallback, "Dep", copy);
    t.w.loaded = loaded;
    await each(t, quiet);
  });

  it("an addon folder that is a link to the project is the project", async () => {
    const t = world();
    writeFileSync(join(t.project, HANDLERS, "EMCP_WB_Clipboard.c"), "// old\n");
    junction(t.project, join(t.fallback, "ProjLink"));
    await each(t, (text) => expect(text).not.toContain("an addon this Workbench loaded"));
  });

  it("a loaded addon whose handler folder is a link to the project's own gets no warning", async () => {
    const t = world();
    writeFileSync(join(t.project, HANDLERS, "EMCP_WB_Clipboard.c"), "// old\n");
    const dep = addon(t.search, "Dep", "none");
    junction(join(t.project, HANDLERS), join(dep, HANDLERS));
    t.w.loaded = ["Proj", "Dep"];
    await each(t, (text) => expect(text).not.toContain("an addon this Workbench loaded"));
  });

  it.each<[string, (t: ReturnType<typeof world>) => void, string]>([
    ["the loaded projects do not name the project", (t) => { addon(t.search, "Dep", "stale"); t.w.loaded = ["Dep"]; }, "the loaded projects of the Workbench could not be read"],
    ["the loaded projects are no list", (t) => { addon(t.search, "Dep", "stale"); t.w.loaded = "Proj"; }, "the loaded projects of the Workbench could not be read"],
    ["the loaded projects hold something else than names", (t) => { addon(t.search, "Dep", "stale"); t.w.loaded = ["Proj", "Dep", 7]; }, "the loaded projects of the Workbench could not be read"],
    ["an unloaded stale sibling shares the ID of a dependency loaded from another folder", (t) => { addon(t.search, "Dep", "stale"); t.w.loaded = ["Proj", "Dep"]; t.w.from = [addon(t.fallback, "Dep", "same")]; }, "Workbench does not show that it loaded that folder"],
    ["Workbench cannot place the loaded ID in the copy's folder", (t) => { addon(t.search, "Dep", "stale"); t.w.loaded = ["Proj", "Dep"]; t.w.from = [join(t.base, "cache", "Dep")]; }, "Workbench does not show that it loaded that folder"],
    ["a handler folder cannot be read", (t) => { addon(t.search, "Dep", "unreadable"); }, "cannot be read"],
    ["an -addonsDir folder is missing", (t) => { t.w.args = ` -addonsDir "${join(t.base, "gone")}"`; }, "cannot be read"],
    ["an -addonsDir is relative", (t) => { t.w.args = " -addonsDir addons"; }, "an -addonsDir on the Workbench command line is not a full path"],
    ["-addonsDir has no value", (t) => { t.w.args = " -addonsDir"; }, "an -addonsDir on the Workbench command line is not a full path"],
  ])("says not checked when %s", async (_name, arrange, why) => {
    const t = world();
    arrange(t);
    await each(t, (text) => {
      expect(text).toContain(NOT_CHECKED);
      expect(text).toContain(why);
      expect(text).not.toContain("an addon this Workbench loaded");
    });
  });

  it.each<[string, Partial<Config>, string, string]>([
    ["a profile", { profile: "a" }, "127.0.0.1", "this session has a profile"],
    ["a remote host", {}, "10.0.0.5", "the NET API host is not this PC"],
  ])("I12: %s says not checked and reads no process", async (_name, config, host, why) => {
    const t = world();
    addon(t.search, "Dep", "stale");
    t.w.config = config;
    t.w.host = host;
    const { replies, probes } = await t.run();
    for (const text of replies) expect(text).toContain(`${NOT_CHECKED} (${why}).`);
    expect(probes).toBe(0);
  });
});
