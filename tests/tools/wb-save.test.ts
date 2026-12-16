import { describe, it, expect, afterEach, vi } from "vitest";
import { createServer, type Socket } from "node:net";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WorkbenchClient } from "../../src/workbench/client.js";
import { ownWorkbench } from "../helpers/own-workbench.js";
import { registerWbEditorTools } from "../../src/tools/wb-editor.js";
import { formatConnectionStatus } from "../../src/workbench/status.js";
import type { Config } from "../../src/config.js";
import { decodeInt32LE, decodePascalString, encodePascalString } from "../../src/workbench/protocol.js";

vi.mock("../../src/utils/process.js", async (orig) => ({ ...(await orig<typeof import("../../src/utils/process.js")>()), findPids: () => [] }));

type Result = { content: { text: string }[]; isError?: boolean };
type Handler = (args: Record<string, unknown>) => Promise<Result>;

function mockWorkbench(handler: (apiFunc: string, params: Record<string, unknown>) => unknown) {
  const open = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, (socket: Socket) => {
    open.add(socket);
    socket.on("close", () => open.delete(socket));
    const chunks: Buffer[] = [];
    socket.on("data", (c) => chunks.push(c));
    socket.on("end", () => {
      const buf = Buffer.concat(chunks);
      let offset = decodeInt32LE(buf, 0).bytesRead;
      offset += decodePascalString(buf, offset).bytesRead;
      offset += decodePascalString(buf, offset).bytesRead;
      const { APIFunc, ...params } = JSON.parse(decodePascalString(buf, offset).value);
      const answer = handler(APIFunc, params);
      if (answer !== undefined) socket.end(Buffer.concat([encodePascalString("Ok"), encodePascalString(JSON.stringify(answer))]));
    });
  });
  server.listen(0);
  const addr = server.address();
  return {
    port: addr && typeof addr !== "string" ? addr.port : 0,
    close: () => new Promise<void>((res) => {
      server.close(() => res());
      for (const s of open) s.destroy();
    }),
  };
}

let mock: ReturnType<typeof mockWorkbench> | undefined;
afterEach(async () => {
  vi.unstubAllEnvs();
  await mock?.close();
  mock = undefined;
});

function setup(info: Record<string, unknown>, onSave: (folder: string, params: Record<string, unknown>) => unknown, config = {} as Config) {
  const folder = mkdtempSync(join(tmpdir(), "emcp-save-"));
  mkdirSync(join(folder, "W_Layers"));
  for (const f of ["W.ent", "W.ent.meta", "W_Layers/default.layer", "Other.ent"]) writeFileSync(join(folder, f), "x");
  const actions: string[] = [];
  mock = mockWorkbench((f, p) => {
    if (f === "EMCP_WB_GetState") return { status: "ok", mode: actions.includes("play") ? "game" : "edit" };
    actions.push(String(p.action));
    if (p.action === "worldInfo") return { status: "ok", worldPath: "$Test:Worlds/W.ent", absPath: join(folder, "W.ent"), entityCount: 3, ...info };
    return onSave(folder, p);
  });
  const client = new WorkbenchClient("127.0.0.1", mock.port);
  client.worldProbe = { netstat: async () => "Active Connections\r\n", titles: async () => ({ unavailable: "not reached" }) };
  ownWorkbench(client);
  const tools: Record<string, Handler> = {};
  const descriptions: Record<string, string> = {};
  registerWbEditorTools(
    { registerTool: (n: string, d: { description: string }, h: Handler) => ((tools[n] = h), (descriptions[n] = d.description)) } as unknown as McpServer,
    client,
    config
  );
  return { folder, actions, client, descriptions, save: (args: Record<string, unknown> = {}) => tools.wb_save(args), play: () => tools.wb_play({}) };
}
const later = (folder: string, f: string) => writeFileSync(join(folder, f), "changed by the save");

describe("wb_save", () => {
  it("refuses Save As without calling Workbench", async () => {
    const t = setup({}, () => ({ status: "ok", saved: true }));
    const r = await t.save({ path: "Worlds/Copy.ent" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Save As is not reachable from the 1.8 script API: GameWorldEditor (which has SaveWorldAs) is not a Workbench module");
    expect(t.actions).toEqual([]);
  });

  it.each([
    [{ worldPath: "" }, "No world file: the open world is unnamed"],
    [{ prefabEditMode: true }, "Prefab edit mode: wb_save saves worlds. Use wb_prefabs save"],
    [{ absPath: "" }, "has no file on disk"],
    [{ gameMode: true }, "Play mode: stop it with wb_stop before saving"],
  ])("refuses %j without a save call", async (info, text) => {
    const t = setup(info, () => ({ status: "ok", saved: true }));
    const r = await t.save();
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(text);
    expect(t.actions).toEqual(["worldInfo"]);
  });

  it("refuses a world inside a forbidden root without a save call", async () => {
    const t = setup({}, () => ({ status: "ok", saved: true }));
    vi.stubEnv("ENFUSION_FORBIDDEN_DIRS", t.folder);
    const r = await t.save();
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`is inside ${t.folder}`);
    expect(r.content[0].text).toContain("Nothing was saved");
    expect(t.actions).toEqual(["worldInfo"]);
  });

  it("refuses a world in a protected addon without a save call", async () => {
    const t = setup({}, () => ({ status: "ok", saved: true }), { protectedAddons: ["ABCDEF0123456789"] } as Config);
    writeFileSync(join(t.folder, "addon.gproj"), 'GameProject {\n GUID "ABCDEF0123456789"\n}\n');
    const r = await t.save();
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("ENFUSION_PROTECTED_ADDONS");
    expect(r.content[0].text).toContain("Nothing was saved");
    expect(t.actions).toEqual(["worldInfo"]);
  });

  it("passes the checked world to the handler, which refuses another world", async () => {
    let sent: Record<string, unknown> = {};
    const t = setup({}, (_f, p) => {
      sent = p;
      return { status: "error", message: "The open world is $Test:Worlds/Other.ent, not $Test:Worlds/W.ent. Nothing was saved." };
    });
    const r = await t.save();
    expect(sent).toMatchObject({ action: "save", expectedWorld: "$Test:Worlds/W.ent" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("not $Test:Worlds/W.ent. Nothing was saved.");
    expect(r.content[0].text).not.toContain("World saved");
  });

  it("refuses without a save call when worldInfo reports no entity count, since an older save handler ignores the world check", async () => {
    const t = setup({ entityCount: undefined }, () => ({ status: "ok", saved: true }));
    const r = await t.save();
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("do not report the entity count");
    expect(r.content[0].text).toContain("Nothing was saved");
    expect(t.actions).toEqual(["worldInfo"]);
  });

  it.each(["wb_save", "wb_play"])("an old handler (no worldInfo) is refused by %s and never asked to act", async (tool) => {
    const t = setup({}, () => ({ status: "ok", saved: true }));
    mock!.close();
    mock = mockWorkbench((f, p) => {
      if (f === "EMCP_WB_GetState") return { status: "ok", mode: "edit" };
      t.actions.push(String(p.action));
      return { status: "error", message: `Unknown action: ${p.action}. Valid: play, stop, save, saveAs, undo, redo, openResource` };
    });
    const client = new WorkbenchClient("127.0.0.1", mock.port);
    const tools: Record<string, Handler> = {};
    registerWbEditorTools({ registerTool: (n: string, _d: unknown, h: Handler) => (tools[n] = h) } as unknown as McpServer, client, {} as Config);
    const r = await tools[tool]({});
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("EMCP_WB_EditorControl is out of date");
    expect(t.actions).toEqual(["worldInfo"]);
  });

  it.each([1, true])("lists the files the save wrote with saved=%j", async (saved) => {
    const t = setup({}, (folder) => {
      later(folder, "W.ent");
      later(folder, "W_Layers/default.layer");
      return { status: "ok", saved };
    });
    const r = await t.save();
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain("**World saved**\nWorld: $Test:Worlds/W.ent\n");
    expect(r.content[0].text).toContain(`Written (2) under ${t.folder}: W.ent, W_Layers/default.layer\nNot changed: 2 other files\nSave() returned true`);
    expect(t.actions).toEqual(["worldInfo", "save"]);
  });

  it.each([0, false])("files written with saved=%j still lead with World saved", async (saved) => {
    const t = setup({}, (folder) => {
      later(folder, "W.ent");
      return { status: "ok", saved };
    });
    const r = await t.save();
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text.startsWith("**World saved**\n")).toBe(true);
    expect(r.content[0].text).toContain("Written (1) under");
    expect(r.content[0].text).toContain("\nSave() returned false" + formatConnectionStatus(t.client));
  });

  it.each([[0, 1], [false, true]])("no change is not an error with %j but is with %j", async (off, on) => {
    let r = await setup({}, () => ({ status: "ok", saved: off })).save();
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain("Save() returned false and no file changed");
    await mock!.close();
    r = await setup({}, () => ({ status: "ok", saved: on })).save();
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Save() returned true but no file under");
  });

  describe.each([true, false])("with files changed=%j", (changed) => {
    it.each([undefined, null, "1", 2])("reports saved=%j as unread", async (saved) => {
      const t = setup({}, (folder) => {
        if (changed) later(folder, "W.ent");
        return { status: "ok", saved };
      });
      const r = await t.save();
      expect(r.content[0].text).toContain("Save() result unread");
      expect(r.content[0].text).not.toContain("Save() returned false");
      expect(r.content[0].text.includes("**World saved**")).toBe(changed);
      expect(r.isError).toBe(changed ? undefined : true);
    });
  });

  it("says the file list is incomplete when the world folder could not be read completely", async () => {
    const t = setup({}, (folder) => {
      const deep = join(folder, "W_Layers", "Buildings", "Town", "Center");
      mkdirSync(deep, { recursive: true });
      writeFileSync(join(deep, "Props.layer"), "x");
      return { status: "ok", saved: true };
    });
    mkdirSync(join(t.folder, "W_Layers", "Buildings", "Town", "Center"), { recursive: true });
    const r = await t.save();
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("incomplete");
    expect(r.content[0].text).not.toContain("Check terrain files");
    expect(r.content[0].text).not.toMatch(/no file under .* changed/);
  });

  it("a timeout says a dialog probably blocks every call, and lists what changed so far", async () => {
    const t = setup({}, (folder) => {
      later(folder, "W.ent");
      return undefined;
    });
    const call = t.client.call.bind(t.client);
    vi.spyOn(t.client, "call").mockImplementation((f, p, o) => call(f, p, o?.timeout ? { ...o, timeout: 300 } : o));
    const r = await t.save();
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toBe("No answer from Workbench in 30 s. A dialog is probably open and blocks every MCP call until it is answered. Files changed so far: W.ent." + formatConnectionStatus(t.client));
  });
});

describe("wb_play", () => {
  const ok = () => ({ status: "ok", message: "playing" });

  it.each([
    ["no file on disk", { absPath: "" }],
    ["a world in a forbidden root", {}],
  ])("refuses %s before the play call and says to play a sub-scene in a test addon", async (_n, info) => {
    const t = setup(info, ok);
    if (!("absPath" in info)) vi.stubEnv("ENFUSION_FORBIDDEN_DIRS", t.folder);
    const r = await t.play();
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Play is refused on a world without a writable file");
    expect(r.content[0].text).toContain("sub-scene of it in your own test addon");
    expect(t.actions).toEqual(["worldInfo"]);
  });

  it("an unnamed world gets the unnamed-world text, no play call", async () => {
    const t = setup({ worldPath: "" }, ok);
    const r = await t.play();
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("No world file: the open world is unnamed");
    expect(t.actions).toEqual(["worldInfo"]);
  });

  it("plays a world whose file is in a test folder", async () => {
    const t = setup({}, ok);
    const r = await t.play();
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain("**Play Mode Started**");
    expect(t.actions).toEqual(["worldInfo", "worldInfo", "play"]);
  });

  it("the description states the refusal", () => {
    const d = setup({}, ok).descriptions.wb_play;
    expect(d).toContain("Refuses, without playing,");
    expect(d).toContain("Play a sub-scene of it in your own test addon");
  });
});
