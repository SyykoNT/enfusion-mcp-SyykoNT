import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { rmSync } from "../helpers/rm-tree.js";

const home = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "emcp-close-home-"));
  process.env.USERPROFILE = process.env.HOME = h;
  return h;
});
const sys = vi.hoisted(() => ({ unreadStamp: "", signals: [] as unknown[][], sleeps: [] as number[], onSleep: () => {} }));
vi.mock("../../src/utils/process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  killPids: (...a: unknown[]) => void sys.signals.push(a),
  findPids: () => [],
  sleep: async (ms: number) => {
    sys.sleeps.push(ms);
    sys.onSleep();
  },
}));

vi.mock("node:fs", async (orig) => {
  const fs = await orig<typeof import("node:fs")>();
  const statSync = ((...args: Parameters<typeof fs.statSync>) => {
    if (args[0] === sys.unreadStamp) throw Object.assign(new Error("unreadable"), { code: "EACCES" });
    return fs.statSync(...args);
  }) as typeof fs.statSync;
  return { ...fs, statSync };
});

vi.mock("node:fs/promises", async (orig) => {
  const real = await orig<typeof import("node:fs/promises")>();
  return {
    ...real,
    stat: (...a: Parameters<typeof real.stat>) => (String(a[0]).endsWith("locked.bin") ? Promise.reject(new Error("EBUSY")) : real.stat(...a)),
  };
});

const { bench, row, CLEAN, DIRTY, CREATED } = await import("../helpers/close.js");
const { registerWbEditorTools } = await import("../../src/tools/wb-editor.js");
const { registerWbLayers } = await import("../../src/tools/wb-layers.js");
const { PLAY_SETTLE_MS } = await import("../../src/tools/wb-launch.js");
type Bench = Awaited<ReturnType<typeof bench>>;

const benches: Bench[] = [];
async function setup(options: Parameters<typeof bench>[0] = {}): Promise<Bench> {
  const b = await bench(options);
  benches.push(b);
  return b;
}
beforeEach(() => {
  sys.signals = [];
  sys.sleeps = [];
  sys.onSleep = () => {};
});
afterEach(async () => {
  expect(sys.signals).toEqual([]);
  for (const b of benches.splice(0)) {
    expect(b.exits.filter((e) => e.save !== false)).toEqual([]);
    await b.stop();
    rmSync(b.dir, { recursive: true, force: true });
  }
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

const acts = (b: Bench) => ({ exits: b.exits.length, kills: b.kills.length, windows: sys.signals.length });
const NOTHING = { exits: 0, kills: 0, windows: 0 };
const ONE_EXIT = { exits: 1, kills: 0, windows: 0 };
const NONE = { status: "ok", worldPath: "", absPath: "", prefabEditMode: false, gameMode: false, entityCount: 0 };

describe("the save evidence of a default close", () => {
  const writes = (b: Bench, saved: unknown, ...files: ("ent" | "layer" | "other")[]) => () => {
    for (const f of files) b.write(f === "other" ? join(b.dir, "world", "Other.txt") : b[f]);
    return { status: "ok", ...(saved === undefined ? {} : { saved }) };
  };

  it.each<[string, boolean, ("ent" | "layer" | "other")[], string, "saved" | "clean" | "not-saved" | "unknown"]>([
    ["false, the .ent written, title clean", false, ["ent"], "clean", "saved"],
    ["false, a layer file written, title clean", false, ["layer"], "clean", "saved"],
    ["false, the world's files written, title still dirty", false, ["ent"], "dirty", "not-saved"],
    ["false, only a non-world file written, title clean", false, ["other"], "clean", "not-saved"],
    ["false, nothing written, title clean", false, [], "clean", "clean"],
    ["false, nothing written, title dirty", false, [], "dirty", "not-saved"],
    ["the title cannot be read", false, ["ent"], "none", "unknown"],
    ["true, a world file written", true, ["ent"], "clean", "saved"],
    ["true, no world file written, title clean", true, [], "clean", "clean"],
    ["true, no world file written, title dirty", true, [], "dirty", "not-saved"],
  ])("%s", async (_name, saved, files, title, verdict) => {
    const b = await setup();
    b.save = writes(b, Number(saved), ...files);
    b.titles = title === "none" ? "no window is visible" : [title === "clean" ? CLEAN : DIRTY];
    const r = await b.close();
    if (verdict === "saved" || verdict === "clean") {
      expect(r).toMatchObject({ isError: false });
      expect(r.text).toContain("**Workbench closed.** PID 500: exit answered.");
      expect(r.text).toContain(verdict === "saved" ? "World saved (1 file(s))." : "Nothing to save: no file was written and the World Editor title shows no unsaved change.");
      expect(acts(b)).toEqual(ONE_EXIT);
      expect(b.exits).toEqual([{ save: false, guard: true, expectedWorld: "$Test:Worlds/W.ent", expectedEntities: 3 }]);
    } else {
      expect(r.isError).toBe(true);
      expect(r.text).toContain("**Not closed.** PID 500: The world was not saved. The save was attempted but not confirmed:");
      expect(acts(b)).toEqual(NOTHING);
    }
  });

  it("requires a World Editor title, not a clean-looking resource window", async () => {
    const b = await setup();
    b.save = writes(b, 0);
    b.titles = [{ cls: "Qt", text: "Resource Manager" }];
    expect((await b.close()).isError).toBe(true);
    expect(acts(b)).toEqual(NOTHING);
  });
  it("a null save reply supplies no evidence", async () => {
    const b = await setup();
    b.save = () => null as never;
    expect((await b.close()).text).toContain("The reply does not say what Save() returned");
    expect(acts(b)).toEqual(NOTHING);
  });
  it.each(["save", "final read"])("a layer created during the %s is not cleared", async (when) => {
    const b = await setup();
    const send = b.client.callPinned.bind(b.client);
    b.client.callPinned = async (...args) => {
      const result = await send(...args);
      if ((when === "save" && args[1].action === "save") || (when === "final read" && args[1].action === "worldInfo" && b.sent.includes("EMCP_WB_EditorControl:save"))) await b.client.markLayerCreated();
      return result as never;
    };
    expect((await b.close()).isError).toBe(true);
    expect(b.client.layerPending).toBe(true);
    expect(acts(b)).toEqual(NOTHING);
  });
  it("saving a different owned run never clears the marked run's layer", async () => {
    const b = await setup({ pids: [500, 501] });
    b.listener = 501;
    await b.client.markLayerCreated();
    b.listener = 500;
    const r = await b.close();
    expect(r.isError).toBe(true);
    expect(b.client.layerPending).toBe(true);
    expect(acts(b)).toEqual(NOTHING);
  });
  const deep = (b: Bench) => join(b.dir, "world", "a", "b", "c", "d");
  const locked = (b: Bench) => join(b.dir, "world", "locked.bin");
  const many = (b: Bench) => {
    for (let i = 0; i < 5000; i++) writeFileSync(join(b.dir, "world", `f${i}`), "");
  };
  it.each<[string, (b: Bench) => void, (b: Bench) => void]>([
    ["before only: a folder deeper than the walk", (b) => mkdirSync(deep(b), { recursive: true }), (b) => rmSync(deep(b), { recursive: true })],
    ["after only: a folder deeper than the walk", () => {}, (b) => void mkdirSync(deep(b), { recursive: true })],
    ["before only: more files than the cap", many, (b) => { for (let i = 0; i < 5000; i++) rmSync(join(b.dir, "world", `f${i}`)); }],
    ["before only: unreadable entry", (b) => b.write(join(b.dir, "world", "locked.bin")), (b) => rmSync(join(b.dir, "world", "locked.bin"))],
    ["after only: more files than the cap", () => {}, many],
    ["after only: an entry that cannot be read", () => {}, (b) => writeFileSync(locked(b), "x")],
  ])("an incomplete snapshot (%s) is unknown: nothing sent", async (_n, before, during) => {
    const b = await setup();
    before(b);
    b.save = () => (during(b), b.write(b.ent), { status: "ok", saved: true });
    const r = await b.close();
    expect(r.isError).toBe(true);
    expect(r.text).toContain("The world folder could not be read completely.");
    expect(acts(b)).toEqual(NOTHING);
  });

  it.each([["missing", undefined], ["not a boolean", "yes"]])("`saved` %s is unknown: nothing sent and the layer stays pending", async (_n, saved) => {
    const b = await setup();
    await b.client.markLayerCreated();
    b.save = writes(b, saved, "ent");
    const r = await b.close();
    expect(r.isError).toBe(true);
    expect(r.text).toContain("The reply does not say what Save() returned.");
    expect(acts(b)).toEqual(NOTHING);
    expect(b.client.layerPending).toBe(true);
  });

  it("a pending layer stays pending through an unconfirmed save, a refusal and no world, until a save is confirmed", async () => {
    const b = await setup();
    const tools: Record<string, (a: Record<string, unknown>) => Promise<unknown>> = {};
    registerWbEditorTools({ registerTool: (n: string, _d: unknown, h: (typeof tools)[string]) => { tools[n] = h; } } as unknown as McpServer, b.client, b.config);
    await b.client.markLayerCreated();

    b.save = writes(b, false, "ent");
    b.titles = [DIRTY];
    await tools.wb_save({});
    expect(b.client.layerPending).toBe(true);
    b.save = writes(b, false);
    b.titles = [CLEAN];
    expect((await b.close()).text).toContain("A layer this MCP created is not saved.");
    expect(acts(b)).toEqual(NOTHING);
    expect(b.client.layerPending).toBe(true);

    b.world = { status: "ok", worldPath: "$Test:P.ent", absPath: "" };
    await tools.wb_save({});
    expect(b.client.layerPending).toBe(true);
    b.mode = { status: "ok", mode: "no_world" };
    await tools.wb_save({});
    expect(b.client.layerPending).toBe(true);

    b.mode = { status: "ok", mode: "edit" };
    b.world = { status: "ok", worldPath: "$Test:Worlds/W.ent", absPath: b.ent, entityCount: 3 };
    b.save = writes(b, false, "layer");
    await tools.wb_save({});
    expect(b.client.layerPending).toBe(false);
  });

  it.each<[string, Bench["mode"]]>([
    ["fails", { status: "error", message: "boom" }],
    ["is malformed", { status: "ok", mode: "sideways" }],
    ["has no status", { mode: "no_world" }],
  ])("a mode probe that %s after a cached no_world is unknown, never no world", async (_n, mode) => {
    const b = await setup();
    b.client.setMode("no_world");
    b.mode = mode;
    const r = await b.close();
    expect(r.isError).toBe(true);
    expect(r.text).toContain("could not read the Workbench mode");
    expect(r.text).not.toContain("no world is open");
    expect(acts(b)).toEqual(NOTHING);
  });

  it.each(["no_world", "no_world_editor"])("a proven %s closes with nothing to save", async (mode) => {
    const b = await setup();
    b.mode = { status: "ok", mode };
    b.world = NONE as never;
    const r = await b.close();
    expect(r).toEqual({ isError: false, text: "**Workbench closed.** PID 500: exit answered. Nothing to save: no world is open." });
    expect(b.sent).toEqual(["EMCP_WB_GetState", "EMCP_WB_GetState", "EMCP_WB_EditorControl:worldInfo", "EMCP_WB_Exit"]);
  });

  const STALE = "A refused open left the world in this Workbench unstable, so saving it could crash Workbench.";
  it.each<[string, (b: Bench) => unknown, string]>([
    ["play mode", (b) => (b.mode = { status: "ok", mode: "game" }), "Workbench is in play mode"],
    ["an unnamed world", (b) => (b.world = { status: "ok", worldPath: "" }), "No world file: the open world is unnamed."],
    ["prefab edit mode", (b) => (b.world = { status: "ok", prefabEditMode: true }), "Prefab edit mode"],
    ["a packed world", (b) => (b.world = { status: "ok", worldPath: "$T:P.ent", absPath: "" }), "has no file on disk that Workbench could resolve"],
    ["a stale world", (b) => ((b.client as unknown as { worldStale: number }).worldStale = 500), STALE],
  ])("%s: refused without force; force discards with save:false and says so", async (_n, arrange, why) => {
    const b = await setup();
    arrange(b);
    const r = await b.close();
    expect(r.isError).toBe(true);
    expect(r.text).toContain("**Not closed.** PID 500: The world was not saved. Saving was refused:");
    expect(r.text).toContain(why);
    expect(acts(b)).toEqual(NOTHING);
    const forced = await b.close({ force: true });
    expect(forced).toMatchObject({ isError: false });
    expect(forced.text).toContain("**Workbench closed.** PID 500: exit answered. Saving was refused:");
    expect(b.exits).toEqual([{ save: false }]);
    expect(b.sent).not.toContain("EMCP_WB_EditorControl:save");
  });
});

describe("a layer this MCP created", () => {
  const file = (b: Bench, name = "L1") => join(b.dir, "world", "W_Layers", `${name}.layer`);
  async function layered(...names: string[]) {
    const b = await setup();
    const tools: Record<string, (a: Record<string, unknown>) => Promise<unknown>> = {};
    const server = { registerTool: (n: string, _d: unknown, h: (typeof tools)[string]) => { tools[n] = h; } } as unknown as McpServer;
    registerWbEditorTools(server, b.client, b.config);
    registerWbLayers(server, b.client, b.config);
    const create = async (name: string) => void (await tools.wb_layers({ action: "create", name }));
    for (const name of names.length ? names : ["L1"]) await create(name);
    b.save = () => ({ status: "ok", saved: false });
    return { b, create, save: () => tools.wb_save({}), open: () => b.client.checkWorldOpen("Worlds/Other.ent") };
  }
  const REFUSED = {
    refuse: expect.stringContaining("Get a confirmed save with wb_save, or save the world in Workbench so that the new layer's .layer file is on disk and the World Editor title shows no *"),
  };

  it("a confirmed save clears the mark", async () => {
    const { b, save } = await layered();
    expect(b.client.layerPending).toBe(true);
    b.save = () => (b.write(file(b)), { status: "ok", saved: true });
    await save();
    expect(b.client.layerPending).toBe(false);
  });

  it.each(["wb_close", "a world open", "wb_save", "the layer line"])("its file on disk and a clean title clear the mark (%s)", async (who) => {
    const { b, save, open } = await layered();
    writeFileSync(file(b), "saved by hand");
    if (who === "wb_close") expect((await b.close()).text).toContain("**Workbench closed.** PID 500: exit answered. Nothing to save:");
    else if (who === "a world open") expect(await open()).toBeUndefined();
    else if (who === "wb_save") await save();
    else expect(await b.client.layerWarning()).toBe("");
    expect(b.client.layerPending).toBe(false);
  });

  it.each<[string, (b: Bench) => void]>([
    ["its file is missing", () => {}],
    ["the title is dirty", (b) => (writeFileSync(file(b), "saved by hand"), void (b.titles = [DIRTY]))],
    ["the title cannot be read", (b) => (writeFileSync(file(b), "saved by hand"), void (b.titles = "no window is visible"))],
  ])("the mark stays when %s", async (_n, arrange) => {
    const { b, save, open } = await layered();
    arrange(b);
    await save();
    expect((await b.close()).isError).toBe(true);
    expect(await b.client.layerWarning()).not.toBe("");
    expect(await open()).toEqual(REFUSED);
    expect(b.client.layerPending).toBe(true);
    expect(acts(b)).toEqual(NOTHING);
  });

  it("a file that was there at the create proves nothing until it changes", async () => {
    const b0 = await setup();
    writeFileSync(file(b0), "left over");
    const tools: Record<string, (a: Record<string, unknown>) => Promise<unknown>> = {};
    registerWbLayers({ registerTool: (n: string, _d: unknown, h: (typeof tools)[string]) => { tools[n] = h; } } as unknown as McpServer, b0.client, b0.config);
    await tools.wb_layers({ action: "create", name: "L1" });
    expect(await b0.client.checkWorldOpen("Worlds/Other.ent")).toEqual(REFUSED);
    writeFileSync(file(b0), "written again by a save");
    expect(await b0.client.checkWorldOpen("Worlds/Other.ent")).toBeUndefined();
  });

  it("an unreadable baseline does not prove that the layer was absent", async () => {
    const b = await setup();
    const path = join(b.dir, "baseline.layer");
    writeFileSync(path, "x");
    sys.unreadStamp = path;
    try { await b.client.markLayerCreated(path); } finally { sys.unreadStamp = ""; }
    expect(await b.client.layerPersisted(async () => ({ state: "clean" }))).toBe(false);
  });
  it("every created layer needs its own file", async () => {
    const { b, open } = await layered("L1", "L2");
    writeFileSync(file(b, "L2"), "x");
    expect(await open()).toEqual(REFUSED);
    writeFileSync(file(b, "L1"), "x");
    expect(await open()).toBeUndefined();
  });
});

describe("the final check right before the exit", () => {
  const afterSave = (b: Bench, after: () => void) => {
    b.save = () => (b.write(b.ent), after(), { status: "ok", saved: true });
  };

  it.each<[string, (b: Bench) => void]>([
    ["another world", (b) => (b.world = { status: "ok", worldPath: "$Test:Worlds/Other.ent", absPath: b.ent })],
    ["the world is dirty again", (b) => (b.titles = [DIRTY])],
  ])("%s: not closed, no exit", async (_n, change) => {
    const b = await setup();
    afterSave(b, () => change(b));
    const r = await b.close();
    expect(r.isError).toBe(true);
    expect(r.text).toContain("**Not closed: the world changed during the close.** PID 500: World saved (1 file(s)). No exit was sent.");
    expect(acts(b)).toEqual(NOTHING);
  });

  it("the final read fails: not closed, no exit", async () => {
    const b = await setup();
    afterSave(b, () => (b.world = { status: "error", message: "boom" }));
    const r = await b.close();
    expect(r.isError).toBe(true);
    expect(r.text).toContain("**Not closed.** PID 500: The final check failed: Could not read the open world: boom.");
    expect(acts(b)).toEqual(NOTHING);
  });

  it("saved, but the title cannot be read at the final check: not closed, no exit", async () => {
    const b = await setup();
    afterSave(b, () => (b.titles = "no window is visible"));
    const r = await b.close();
    expect(r.isError).toBe(true);
    expect(r.text).toContain("**Not closed.** PID 500: The final check failed: no window is visible.");
    expect(acts(b)).toEqual(NOTHING);
  });

  it("no world, but the fresh probe reports a world: not closed, no exit", async () => {
    const b = await setup();
    let probes = 0;
    Object.defineProperty(b, "mode", { get: () => ({ status: "ok", mode: probes++ ? "edit" : "no_world" }) });
    const r = await b.close();
    expect(r.isError).toBe(true);
    expect(r.text).toContain("**Not closed: the world changed during the close.**");
    expect(acts(b)).toEqual(NOTHING);
  });

  it("force=true discards a world that changed, and says it changed", async () => {
    const b = await setup();
    afterSave(b, () => (b.titles = [DIRTY]));
    const r = await b.close({ force: true });
    expect(r).toMatchObject({ isError: false });
    expect(r.text).toContain("The world changed during the close; force=true discards what is not saved.");
    expect(b.exits).toEqual([{ save: false }]);
  });

  it("the requests of a default close, in order, and the exit carries save:false", async () => {
    const b = await setup();
    await b.close();
    expect(b.sent).toEqual([
      "EMCP_WB_GetState", "EMCP_WB_EditorControl:worldInfo", "EMCP_WB_EditorControl:save",
      "EMCP_WB_EditorControl:worldInfo", "EMCP_WB_Exit",
    ]);
    expect(b.exits).toEqual([{ save: false, guard: true, expectedWorld: "$Test:Worlds/W.ent", expectedEntities: 3 }]);
  });
});

describe("the exit is conditional on the checked world", () => {
  it("carries the world and entity count of the final check; a refusal by Workbench leaves it open", async () => {
    const b = await setup();
    b.world = { ...(b.world as object), entityCount: 7 } as never;
    b.exit = () => ({ status: "error", message: "Not exiting: an edit is running." });
    const r = await b.close();
    expect(b.exits).toEqual([{ save: false, guard: true, expectedWorld: "$Test:Worlds/W.ent", expectedEntities: 7 }]);
    expect(r.isError).toBe(true);
    expect(r.text).toContain("**Not closed.** PID 500: Workbench refused the exit: Not exiting: an edit is running.");
    expect(b.kills).toEqual([]);
  });

  it("a world read without an entity count (old handler scripts) is not closed and gets no exit", async () => {
    const b = await setup();
    b.world = { status: "ok", worldPath: "$Test:Worlds/W.ent", absPath: b.ent } as never;
    const r = await b.close();
    expect(r.isError).toBe(true);
    expect(r.text).toContain("do not report the entity count");
    expect(b.exits).toEqual([]);
  });

  it("with no world open, the exit expects none", async () => {
    const b = await setup();
    b.mode = { status: "ok", mode: "no_world" };
    b.world = NONE as never;
    await b.close();
    expect(b.exits).toEqual([{ save: false, guard: true, expectedWorld: "" }]);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["reports no entity count (old handler scripts)", { entityCount: undefined }, "do not report the entity count"],
    ["names a world", { worldPath: "$Test:Worlds/W.ent" }, "the world changed during the close"],
    ["reports Play mode", { gameMode: true }, "the world changed during the close"],
  ])("with no world open, a world read that %s gets no exit", async (_n, over, text) => {
    const b = await setup();
    b.mode = { status: "ok", mode: "no_world" };
    b.world = { ...NONE, ...over } as never;
    const r = await b.close();
    expect(r.isError).toBe(true);
    expect(r.text).toContain(text);
    expect(b.exits).toEqual([]);
  });
});

describe("outcomes and headings", () => {
  const closeNoSave = async (arrange: (b: Bench) => void, args: { force?: boolean } = {}) => {
    const b = await setup();
    arrange(b);
    return { b, r: await b.close({ save: false, ...args }) };
  };

  it("exit answered, then gone", async () => {
    const { r } = await closeNoSave(() => {});
    expect(r).toEqual({ isError: false, text: "**Workbench closed.** PID 500: exit answered. Closed without saving." });
  });

  it("exit sent, reply lost, then gone", async () => {
    const { r } = await closeNoSave((b) => (b.exit = () => (b.alive.delete(500), "drop")));
    expect(r).toEqual({ isError: false, text: "**Workbench closed.** PID 500: exit sent, reply lost, run no longer present. Closed without saving." });
  });

  it("ended through its process handle", async () => {
    const { b, r } = await closeNoSave((b) => (b.exit = () => ({ status: "ok" })), { force: true });
    expect(r).toEqual({ isError: false, text: "**Workbench closed.** PID 500: ended through its process handle. Closed without saving. Exit save result unread." });
    expect(b.kills).toEqual([500]);
  });

  it("a run that answers a save and then exits on its own before the exit had already exited", async () => {
    const b = await setup();
    b.save = () => {
      b.write(b.ent);
      queueMicrotask(() => b.alive.delete(500));
      return { status: "ok", saved: true };
    };
    b.rows = (server, client) => (b.alive.has(500) ? [row(server, client, 500)] : []);
    const r = await b.close();
    expect(r.isError).toBe(false);
    expect(r.text).toContain("**Workbench had already exited.** PID 500: World saved (1 file(s)).");
    expect(acts(b)).toEqual(NOTHING);
  });

  it("a run gone before it could be held had already exited", async () => {
    const { b, r } = await closeNoSave((b) => b.held.set(500, { kind: "gone" }));
    expect(r).toEqual({ isError: false, text: "**Workbench had already exited.** PID 500: It was gone before this call acted on it." });
    expect(b.seen.connections).toBe(0);
  });

  it.each<[string, "other" | "failed", string]>([
    ["another creation time", "other", "The process at this PID has another creation time than the owned run."],
    ["a handle that cannot be opened", "failed", "The process could not be held (denied)."],
  ])("%s: not closed, nothing sent", async (_n, kind, why) => {
    const { b, r } = await closeNoSave((b) => b.held.set(500, kind === "other" ? { kind } : { kind, why: "denied" }));
    expect(r).toEqual({ isError: true, text: `**Not closed.** PID 500: ${why} Nothing was sent.` });
    expect(b.seen.connections).toBe(0);
    expect(acts(b)).toEqual(NOTHING);
  });

  it("the exit is answered with an error, then the run ends", async () => {
    const { r } = await closeNoSave((b) => (b.exit = () => (b.alive.delete(500), { status: "error", message: "no exit" })));
    expect(r.isError).toBe(true);
    expect(r.text).toContain("**Workbench exited after an error reply.** PID 500: no exit. The run ended afterwards, cause not verified.");
  });

  it("the kill fails, then the run ends", async () => {
    const { r } = await closeNoSave((b) => {
      b.exit = () => ({ status: "ok" });
      b.killReport = () => (b.alive.delete(500), { issued: true, error: "Windows error 5", state: "running" });
    }, { force: true });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("**Workbench exited; the kill failed.** PID 500: The kill failed: Windows error 5.");
  });

  it("the kill is accepted and the run is still there", async () => {
    const { r } = await closeNoSave((b) => {
      b.exit = () => ({ status: "ok" });
      b.killReport = () => ({ issued: true, state: "running" });
    }, { force: true });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("**Workbench is still running.** PID 500: It was told to terminate through its process handle.");
  });

  it("still running after the exit", async () => {
    const { b, r } = await closeNoSave((b) => (b.exit = () => ({ status: "ok" })));
    expect(r.isError).toBe(true);
    expect(r.text).toContain("**Workbench is still running.** PID 500: Closed without saving. Exit save result unread. It may be showing a dialog. Retry with force=true to kill it.");
    expect(b.kills).toEqual([]);
  });

  it("a failed write with unreadable final status never says the run is still there", async () => {
    const b = await setup();
    const hold = b.client.holdCloseRun;
    b.client.holdCloseRun = async (run) => {
      const held = await hold(run);
      if (held.kind === "held") held.holder.state = async () => "unknown";
      return held;
    };
    b.client.closeSocket = async () => ({ kind: "write-failed", why: "write attempted, delivery unknown" });
    const r = await b.close({ save: false });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("**Workbench state unknown.**");
    expect(r.text).not.toContain("still there");
    expect(acts(b)).toEqual(NOTHING);
  });

  it("the final status cannot be read", async () => {
    const b = await setup();
    const hold = b.client.holdCloseRun;
    b.client.holdCloseRun = async (run) => {
      const held = await hold(run);
      if (held.kind === "held") held.holder.state = async () => "unknown";
      return held;
    };
    const r = await b.close({ save: false });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("**Workbench state unknown.** PID 500:");
  });

  it("nothing listens and no own process: not running", async () => {
    const b = await setup({ pids: [] });
    expect(await b.close()).toEqual({ isError: false, text: "Workbench is not running." });
    expect(b.holds).toEqual([]);
  });

  it("an unreadable process list or listener read is not proof of absence", async () => {
    const b = await setup({ pids: [] });
    b.client.closePids = () => { throw new Error("boom"); };
    expect(await b.close({ force: true })).toEqual({ isError: true, text: "Could not tell what is running; nothing sent." });
    b.client.closePids = () => [];
    b.client.ownerProbe.listeners = async () => "";
    const r = await b.close({ force: true });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("could not be shown free");
  });
});

describe.each([undefined, "W1"])("save, force and ownership on lane %s", (lane) => {
  it("a confirmed save without force: the save gate, then the exit", async () => {
    const b = await setup({ lane });
    expect(await b.close()).toEqual({ isError: false, text: "**Workbench closed.** PID 500: exit answered. World saved (1 file(s))." });
    expect(acts(b)).toEqual(ONE_EXIT);
  });

  it("a refused save without force: nothing sent", async () => {
    const b = await setup({ lane });
    b.mode = { status: "ok", mode: "game" };
    expect((await b.close()).text).toContain("**Not closed.** PID 500: The world was not saved. Saving was refused:");
    expect(acts(b)).toEqual(NOTHING);
  });

  it("no listener, no process of this lane and no record: not running, forced or not", async () => {
    const b = await setup({ lane, pids: [] });
    b.client.runs = async () => [{ pid: 600, created: CREATED, own: false }];
    for (const force of [false, true]) expect(await b.close({ force })).toEqual({ isError: false, text: "Workbench is not running." });
    expect(b.holds).toEqual([]);
  });

  it("an unreadable process list is not proof of absence", async () => {
    const b = await setup({ lane, pids: [] });
    b.client.closePids = () => { throw new Error("boom"); };
    const r = await b.close({ force: true });
    expect(r.isError).toBe(true);
    expect(r.text).toBe("Could not tell what is running; nothing sent.");
    expect(b.holds).toEqual([]);
  });

  it("save=false is the user's discard: only the exit, with save:false", async () => {
    for (const force of [false, true]) {
      const b = await setup({ lane });
      b.titles = [DIRTY];
      expect((await b.close({ save: false, force })).text).toContain("**Workbench closed.**");
      expect(b.sent).toEqual(["EMCP_WB_Exit"]);
      expect(b.exits).toEqual([{ save: false }]);
      expect(b.kills).toEqual([]);
    }
  });

  it("a confirmed save and force: the exit, and no kill when the run exits", async () => {
    const b = await setup({ lane });
    expect((await b.close({ force: true })).text).toContain("**Workbench closed.** PID 500: exit answered. World saved (1 file(s)).");
    expect(acts(b)).toEqual(ONE_EXIT);
  });

  it("an unconfirmed save and force: the discard exit, then the kill for a run that stays", async () => {
    const b = await setup({ lane });
    b.save = () => ({ status: "ok", saved: false });
    b.titles = [DIRTY];
    b.exit = () => ({ status: "ok" });
    const r = await b.close({ force: true });
    expect(r.text).toContain("ended through its process handle.");
    expect(r.text).toContain("The save was attempted but not confirmed:");
    expect(acts(b)).toEqual({ exits: 1, kills: 1, windows: 0 });
    expect(b.exits).toEqual([{ save: false }]);
  });

  it.each<[string, boolean]>([["without", false], ["with", true]])("save=false %s force on a run that stays", async (_n, force) => {
    const b = await setup({ lane });
    b.exit = () => ({ status: "ok" });
    await b.close({ save: false, force });
    expect(acts(b)).toEqual({ exits: 1, kills: force ? 1 : 0, windows: 0 });
  });

  const failures: [string, (b: Bench) => void][] = [
    ["no row for the connection", (b) => (b.rows = () => [])],
    ["another owner", (b) => (b.rows = (server, client) => [row(server, client, 999)])],
    ["an unreadable table", (b) => (b.rows = () => Promise.reject(new Error("boom")))],
    ["nothing listening", (b) => void b.stop()],
  ];

  it.each(failures)("a pinned run whose connection check fails (%s): not closed without force, killed with it", async (_n, arrange) => {
    const b = await setup({ lane });
    arrange(b);
    const r = await b.close();
    expect(r.isError).toBe(true);
    expect(r.text).toContain("**Not closed.** PID 500:");
    expect(r.text).toContain("Saving was refused:");
    expect(r.text).toContain("No exit bytes were written on the refused connection. force=true may end this run");
    expect(acts(b)).toEqual(NOTHING);
    expect(b.seen.bytes).toBe(0);

    const forced = await b.close({ force: true });
    expect(forced).toMatchObject({ isError: false });
    expect(forced.text).toContain("**Workbench closed.** PID 500: ended through its process handle.");
    expect(forced.text).toContain("No exit bytes were written on the refused connection.");
    expect(acts(b)).toEqual({ exits: 0, kills: 1, windows: 0 });
    expect(b.seen.bytes).toBe(0);
  });

  it.each<[string, (b: Bench) => void]>([
    ["the record now names another port", (b) => b.record(500, { port: b.port + 1 })],
    ["the record now names another creation time", (b) => b.record(500, { created: CREATED + 1 })],
    ["the record now names a profile", (b) => b.record(500, { profile: "a" })],
  ])("no kill when %s right before it", async (_n, change) => {
    const b = await setup({ lane });
    b.rows = () => (change(b), []);
    const r = await b.close({ save: false, force: true });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("**Not closed.** PID 500:");
    expect(r.text).toContain("Not killed:");
    expect(acts(b)).toEqual(NOTHING);
  });
});

describe("runs that are not this call's", () => {
  it.each<[string, string | undefined]>([["no lane", undefined], ["lane W1", "W1"]])("a Workbench with no record (%s) is refused and untouched", async (_n, lane) => {
    const b = await setup({ lane });
    b.record(500, { kind: "client" });
    const r = await b.close({ force: true });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("No Workbench here was started by wb_launch");
    expect(b.holds).toEqual([]);
    expect(b.seen.connections).toBe(0);
  });

  it.each<[string, Record<string, unknown>]>([
    ["recorded for another port", { port: 1 }],
    ["started by a profile", { profile: "a" }],
  ])("a Workbench %s is refused and untouched, forced or not", async (_n, over) => {
    const b = await setup();
    b.record(500, over);
    for (const force of [false, true]) {
      const r = await b.close({ force });
      expect(r).toEqual({
        isError: true,
        text: "**Not closed.** No Workbench here was started by wb_launch, or its ownership record does not match.\nNot touched: Workbench pid 500; close it in Workbench or ask whoever uses it.",
      });
    }
    expect(b.holds).toEqual([]);
    expect(b.seen.connections).toBe(0);
    expect(acts(b)).toEqual(NOTHING);
  });

  it.each([undefined, "W1"])("the run is no longer owned once its handle is held (lane %s): nothing sent or ended", async (lane) => {
    const b = await setup({ lane });
    const hold = b.client.holdCloseRun;
    b.client.holdCloseRun = async (run) => {
      const held = await hold(run);
      b.record(500, { profile: "a" });
      b.client.laneState = async () => ({ answer: "foreign", pid: 500, reason: "x" });
      return held;
    };
    const r = await b.close({ force: true });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Nothing was sent.");
    expect(b.seen.connections).toBe(0);
    expect(acts(b)).toEqual(NOTHING);
  });

  it.each([undefined, "W1"])("another lane's Workbench gets no request, signal or kill (lane %s)", async (lane) => {
    const b = await setup({ lane });
    b.alive.add(600);
    b.record(600, { port: 1 });
    b.client.runs = async () => [{ pid: 500, created: CREATED, own: true }, { pid: 600, created: CREATED, own: false }];
    for (const force of [false, true]) {
      b.alive.add(500);
      const r = await b.close({ force });
      expect(r.text).toContain("\nNot touched: Workbench pid 600;");
    }
    expect(b.holds).toEqual([500, 500]);
    expect(b.kills).toEqual([]);
    expect(b.alive.has(600)).toBe(true);
  });

  it("an HTTP profile session refuses an explicit save before reading anything", async () => {
    const b = await setup({ profile: "a" });
    const pids = vi.spyOn(b.client, "closePids");
    const r = await b.close({ force: true });
    expect(r.text).toContain("Save in Workbench or from a stdio session first.");
    expect(pids).not.toHaveBeenCalled();
  });
});

describe("several owned runs", () => {
  it("the one on the port is closed, the other is named as untouched: partly closed", async () => {
    const b = await setup({ pids: [500, 501] });
    const r = await b.close({ save: false });
    expect(r.isError).toBe(true);
    expect(r.text.split("\n")[0]).toBe("**Workbench partly closed.** Left untouched or still open: PID 501.");
    expect(r.text).toContain("\nPID 500: Workbench closed. exit answered.");
    expect(r.text).toContain("\nPID 501: Not closed. PID 500 serves this connection, not PID 501.");
    expect(acts(b)).toEqual(ONE_EXIT);
    expect(b.holds).toEqual([500, 501]);
  });

  it("force closes each through its own handle", async () => {
    const b = await setup({ pids: [500, 501] });
    const r = await b.close({ save: false, force: true });
    expect(r).toMatchObject({ isError: false });
    expect(r.text.split("\n")[0]).toBe("**Workbench closed.**");
    expect(b.kills).toEqual([501]);
  });

  it("lane W1: partly closed too", async () => {
    const b = await setup({ lane: "W1", pids: [500, 501] });
    const r = await b.close({ save: false });
    expect(r.isError).toBe(true);
    expect(r.text.split("\n")[0]).toBe("**Workbench partly closed.** Left untouched or still open: PID 501.");
  });

  it("neither closed: the refusal, never partly closed", async () => {
    const b = await setup({ pids: [500, 501] });
    b.rows = () => [];
    const r = await b.close();
    expect(r.isError).toBe(true);
    expect(r.text.split("\n")[0]).toBe("**Not closed.**");
    expect(r.text).not.toContain("partly");
    expect(acts(b)).toEqual(NOTHING);
  });
});

describe("the wait after Play and the layer line", () => {
  const ENDED = 1_000_000;
  const LAYER_NOTE = "A layer this MCP created is not saved yet and is dropped unless wb_save runs first.";

  it("1 s after Play ended it waits the other 4 s before anything is sent", async () => {
    const b = await setup();
    const clock = vi.spyOn(performance, "now").mockReturnValue(ENDED);
    try {
      b.client.setMode("edit");
      clock.mockReturnValue(ENDED + 1000);
      let atSleep = -1;
      sys.onSleep = () => {
        if (atSleep < 0) atSleep = b.sent.length;
        clock.mockReturnValue(ENDED + PLAY_SETTLE_MS);
      };
      const r = await b.close();
      expect(sys.sleeps).toEqual([1000, 1000, 1000, 1000]);
      expect(atSleep).toBe(0);
      expect(r.text).toContain("Waited 4 s after Play ended before closing.");
    } finally {
      clock.mockRestore();
    }
  });

  it("a dialog that opens during the wait is named, and nothing is sent", async () => {
    const b = await setup();
    const clock = vi.spyOn(performance, "now").mockReturnValue(ENDED);
    try {
      b.client.setMode("edit");
      clock.mockReturnValue(ENDED + 1000);
      b.client.blockingDialog = async () => (sys.sleeps.length ? { text: '"Reload world" buttons: Yes, No', dialogs: [] } : undefined);
      const r = await b.close();
      expect(sys.sleeps).toEqual([1000]);
      expect(r.isError).toBe(true);
      expect(r.text).toContain('"Reload world" buttons: Yes, No');
      expect(acts(b)).toEqual(NOTHING);
      expect(b.sent).not.toContain("EMCP_WB_EditorControl:save");
    } finally {
      clock.mockRestore();
    }
  });

  it("a mode check of the close that finds Play ended waits before the exit", async () => {
    const b = await setup();
    b.client.setMode("play");
    let atSleep: string[] = [];
    sys.onSleep = () => (atSleep = [...b.sent]);
    await b.close();
    const waited = sys.sleeps.reduce((a, b) => a + b, 0);
    expect(waited).toBeGreaterThan(0);
    expect(waited).toBeLessThanOrEqual(PLAY_SETTLE_MS);
    expect(atSleep).not.toContain("EMCP_WB_Exit");
    expect(atSleep).toContain("EMCP_WB_EditorControl:save");
  });

  it("with no Play there is no wait", async () => {
    const b = await setup();
    await b.close();
    expect(sys.sleeps).toEqual([]);
  });

  it("a close that does not save says the layer is dropped; a confirmed save says nothing", async () => {
    let b = await setup();
    await b.client.markLayerCreated();
    expect((await b.close({ save: false })).text).toContain(LAYER_NOTE);
    b = await setup();
    await b.client.markLayerCreated();
    expect((await b.close()).text).not.toContain(LAYER_NOTE);
  });
});

describe("the description", () => {
  it("says what the close does now", async () => {
    const b = await setup();
    expect(b.description).toContain("No window message is sent.");
    expect(b.description).toContain("save=false closes without saving and without a check: Workbench asks nothing, and the unsaved edits are lost.");
    expect(b.description).toContain("Workbench exits only while that world is open, no edit is running and the entity count is unchanged; a property edit made between the last check and the exit is not detected.");
    expect(b.description).toContain("since a successful wb_stop, or since a mode check found edit mode after Play (made before wb_play, wb_stop, wb_save,");
    expect(b.description).not.toContain("by window");
  });
});
