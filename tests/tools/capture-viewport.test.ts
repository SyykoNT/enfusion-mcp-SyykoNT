import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import { existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, statSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { heldSeam } from "../../src/utils/held-files.js";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerCaptureViewport, type ViewportDeps } from "../../src/tools/capture-viewport.js";
import { decodePng, encodePng, type Image } from "../../src/utils/png.js";
import { WorkbenchClient, WorkbenchError, WORLD_STALE } from "../../src/workbench/client.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, unlinkSync: vi.fn(actual.unlinkSync), fstatSync: vi.fn(actual.fstatSync), openSync: vi.fn(actual.openSync), readFileSync: vi.fn(actual.readFileSync), readSync: vi.fn(actual.readSync), writeFileSync: vi.fn(actual.writeFileSync) };
});
const real = await vi.importActual<typeof fs>("node:fs");

const PLAY_TEXT = "Not in Play mode: start Play with wb_play first. Nothing was written.";
const HANDLER_NAME = /^emcp-viewport-[0-9a-f]{32}\.png$/;
const HANDLER_SUFFIX = "\\.enfusion-mcp\\captures\\viewport-staging\\";
const ID = "0123456789abcdef0123456789abcdef";

let root: string;
let home: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "emcp-viewport-test-"));
  home = join(root, ".enfusion-mcp");
  mkdirSync(home);
  vi.mocked(fstatSync).mockReset().mockImplementation(real.fstatSync);
  vi.mocked(readSync).mockReset().mockImplementation(real.readSync);
  vi.mocked(openSync).mockClear();
  vi.mocked(readFileSync).mockClear();
  vi.mocked(writeFileSync).mockClear();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function crc32(bytes: Buffer): number {
  let c = 0xffffffff;
  for (const byte of bytes) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function image(width: number, height: number): Image {
  const data = Buffer.alloc(width * height * 4, 255);
  data.set([10, 20, 30], 0);
  return { width, height, data };
}
const png = (width: number, height: number) => encodePng(image(width, height));

function bmp(): Buffer {
  const out = Buffer.alloc(54 + 8 * 2);
  out.write("BM", 0, "latin1");
  out.writeUInt32LE(54, 10);
  out.writeUInt32LE(40, 14);
  out.writeInt32LE(2, 18);
  out.writeInt32LE(2, 22);
  out.writeUInt16LE(1, 26);
  out.writeUInt16LE(24, 28);
  out.set([255, 0, 0], 54 + 3);
  out.set([0, 0, 255], 54 + 8);
  return out;
}

interface Setup {
  onPoll?: (n: number, path: string) => void;
  reply?: { status: string; message?: string };
  state?: "owned" | "foreign" | "none";
  host?: string;
  dialog?: { text: string; dialogs: never[] };
  deps?: Partial<ViewportDeps>;
  client?: Pick<WorkbenchClient, "call" | "port" | "blockingDialog">;
}

function setup(o: Setup = {}) {
  let path = "";
  let polls = 0;
  let elapsed = 0;
  const call = vi.fn(async (_api: string, params: Record<string, unknown>) => {
    path = params.path as string;
    return o.reply ?? { status: "ok", message: "" };
  });
  const sleep = vi.fn(async (ms: number) => {
    o.onPoll?.(++polls, path);
    elapsed += ms;
  });
  const ownership = vi.fn(async () => ({ state: o.state ?? ("owned" as const) }));
  const deps: Partial<ViewportDeps> = {
    ownership,
    home,
    sleep,
    clock: () => Date.now() - 1_000,
    now: () => new Date("2026-11-29T11:22:33.045Z"),
    suffix: () => ID,
    timeoutMs: 60,
    pollMs: 10,
    ...o.deps,
  };
  const run = async (args: Record<string, unknown> = {}) => {
    const server = new McpServer({ name: "t", version: "0" });
    registerCaptureViewport(server, { workbenchHost: o.host ?? "127.0.0.1" }, o.client ?? { port: 5775, call: call as never, blockingDialog: async () => o.dialog }, deps);
    const client = new Client({ name: "c", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    try {
      const r = await client.callTool({ name: "capture_viewport", arguments: args });
      const content = r.content as { type: string; text?: string; data?: string; mimeType?: string }[];
      return { isError: r.isError === true, text: content.find((c) => c.type === "text")?.text ?? "", image: content.find((c) => c.type === "image") };
    } finally {
      clock.mockRestore();
      await client.close();
    }
  };
  return { call, sleep, ownership, run };
}

const NAME = `emcp-viewport-${ID}.png`;
const STEM = "viewport-20261129-112233-045-01234567";
const expected = () => join(realpathSync.native(home), "captures", "viewport-staging", NAME);
const published = (name = `${STEM}.png`) => join(realpathSync(home), "captures", name);
const decoded = (r: { image?: { data?: string } }) => decodePng(Buffer.from(r.image!.data!, "base64"));
const stagingWarning = (file: string) => `staging file left: ${file} (it is no longer the file that was read)`;
const expectStaging = (file: string, source: Buffer, lines: string[]) => {
  const win = process.platform === "win32";
  expect(lines.filter((line) => line.startsWith("staging file left:"))).toEqual(win ? [] : [stagingWarning(file)]);
  expect(existsSync(file)).toBe(!win);
  if (!win) expect(readFileSync(file).equals(source)).toBe(true);
};
const writes = (suffix: string, bytes: Buffer) => (n: number, path: string) => {
  if (n === 1) writeFileSync(path + suffix, bytes);
};

describe("capture_viewport", () => {
  it.each([
    ["foreign", "refused: the Workbench on port 5775 was not started by this MCP"],
    ["none", "refused: the Workbench on port 5775 is not running"],
  ] as const)("refuses a %s Workbench without calling the handler", async (state, why) => {
    const s = setup({ state });
    const r = await s.run();
    expect([r.isError, r.text]).toEqual([true, why]);
    expect(s.ownership).toHaveBeenCalledWith(5775);
    expect(s.call).not.toHaveBeenCalled();
  });

  it("refuses a NET API host that is not this PC, whatever owns the local port", async () => {
    const s = setup({ host: "192.0.2.1" });
    const r = await s.run();
    expect(r.text).toBe("refused: the Workbench on port 5775 was not started by this MCP");
    expect(s.call).not.toHaveBeenCalled();
  });

  it("is held back by the stale world guard after a refused open", async () => {
    const workbench = new WorkbenchClient("127.0.0.1", 5775);
    workbench.worldProbe = { netstat: async () => "  TCP    0.0.0.0:5775    0.0.0.0:0    LISTENING    4242\r\n", titles: async () => ({ wins: [] }) };
    workbench.ownerProbe.listeners = async () => "";
    const sent: string[] = [];
    vi.spyOn(workbench as unknown as { rawCall: (api: string) => Promise<unknown> }, "rawCall").mockImplementation(async (api) => {
      sent.push(api);
      throw new WorkbenchError("Workbench could not open: Worlds/NoSuchWorld.ent", "API_ERROR");
    });
    await expect(workbench.call("EMCP_WB_EditorControl", { action: "openResource", path: "Worlds/NoSuchWorld.ent" })).rejects.toThrow("could not open");
    sent.length = 0;
    const s = setup({ client: workbench });
    const r = await s.run();
    expect([r.isError, r.text]).toEqual([true, `Capture failed: ${WORLD_STALE}`]);
    expect(sent).toEqual([]);
    expect(s.sleep).not.toHaveBeenCalled();
  });

  it("returns the handler's edit mode refusal without waiting for a file", async () => {
    const s = setup({ reply: { status: "refused", message: PLAY_TEXT } });
    const r = await s.run();
    expect([r.isError, r.text]).toEqual([true, `refused: ${PLAY_TEXT}`]);
    expect(s.sleep).not.toHaveBeenCalled();
  });

  it("names the dialog that blocks the call, and the one that keeps Workbench from listening", async () => {
    const s = setup();
    s.call.mockRejectedValueOnce(new WorkbenchError('a dialog blocks Workbench: "Reload world" buttons: Yes, No', "TIMEOUT", [{ pid: 1, dialogs: [{ hwnd: 1, cls: "Qt", text: "Reload world" } as never] }]));
    const r = await s.run();
    expect(r.isError).toBe(true);
    expect(r.text).toContain('"Reload world" buttons: Yes, No');
    expect(r.text).not.toContain("45 s");
    const steam = setup({ state: "none", dialog: { text: "Could not initialize Steam platform.", dialogs: [] } });
    expect((await steam.run()).text).toContain("Could not initialize Steam platform.");
  });

  it("says a dialog may be open when the handler call times out, and waits for no file", async () => {
    const s = setup();
    s.call.mockRejectedValueOnce(new WorkbenchError('Workbench call "EMCP_WB_Screenshot" timed out after 45000ms', "TIMEOUT"));
    const r = await s.run();
    expect([r.isError, r.text]).toEqual([
      true,
      `refused: the screenshot call did not answer within 45 s; a Script Authorization or other dialog may be open (see wb_dialogs or wb_watch). The engine may still write ${expected()}.png once the dialog is answered: that can happen after this reply, when the folder is no longer held.`,
    ]);
    expect(s.call.mock.calls[0]).toEqual(["EMCP_WB_Screenshot", { path: expected() }, { timeout: 45_000 }]);
    expect(s.sleep).not.toHaveBeenCalled();
  });

  it.each(["", ".png", ".bmp"])("refuses a file already at the requested name + '%s' without calling the handler", async (suffix) => {
    mkdirSync(dirname(expected()), { recursive: true });
    writeFileSync(expected() + suffix, png(2, 2));
    const s = setup();
    const r = await s.run();
    expect([r.isError, r.text]).toEqual([true, `refused: ${expected()}${suffix} already exists`]);
    expect(s.call).not.toHaveBeenCalled();
    expect(readFileSync(expected() + suffix).equals(png(2, 2))).toBe(true);
  });

  it("never uses a candidate created before the call started", async () => {
    const s = setup({ onPoll: writes(".png", png(2, 2)), deps: { clock: () => Date.now() + 60_000 } });
    const r = await s.run();
    expect(r.isError).toBe(true);
    expect(r.image).toBeUndefined();
    expect(r.text).toBe(`refused: no new screenshot file appeared within 0.06 s\n- ${expected()}.png: created before this call started`);
  });

  it.each([
    [30, true],
    [60, false],
  ])("a new file created %i ms before the start is used: %s", async (before, used) => {
    const made = join(root, "made.png");
    writeFileSync(made, png(2, 2));
    const born = statSync(made).birthtimeMs;
    const s = setup({
      onPoll: (n, path) => {
        if (n === 1) renameSync(made, `${path}.png`);
      },
      deps: { clock: () => born + before },
    });
    const r = await s.run();
    expect(r.isError).toBe(!used);
    expect(r.image !== undefined).toBe(used);
    if (!used) expect(r.text).toContain(`- ${expected()}.png: created before this call started`);
  });

  it("says why a new file that does not decode did not count", async () => {
    const r = await setup({ onPoll: writes("", Buffer.from("not an image")) }).run();
    expect(r.text).toContain(`- ${expected()}: neither a PNG nor a BMP file`);
  });

  it("returns a PNG that appears after two polls, scaled to 1600 by default", async () => {
    const source = png(4000, 2000);
    const s = setup({
      onPoll: (n, path) => {
        if (n === 2) writeFileSync(`${path}.png`, source);
      },
    });
    const r = await s.run();
    expect(r.isError).toBe(false);
    expect(s.call).toHaveBeenCalledWith("EMCP_WB_Screenshot", { path: expected() }, { timeout: 45_000 });
    expect(s.sleep).toHaveBeenCalledTimes(3);
    expect(r.image!.mimeType).toBe("image/png");
    expect([decoded(r).width, decoded(r).height]).toEqual([1600, 800]);
    const lines = r.text.split("\n");
    expect(lines.slice(0, 7)).toEqual([
      `saved: ${published()}`,
      "produced format: PNG",
      `name as produced: ${NAME}.png`,
      "captured size: 4000x2000",
      "returned size: 1600x800",
      "method: System.MakeScreenshot (EMCP_WB_Screenshot)",
      "blank: no",
    ]);
    expect(lines[7]).toMatch(/^time from call to file: \d+ ms$/);
    expect(lines).toHaveLength(process.platform === "win32" ? 8 : 9);
    expect(readFileSync(published()).equals(source)).toBe(true);
    expectStaging(`${expected()}.png`, source, lines);
  });

  it.runIf(process.platform === "win32").each([false, true])("G4/F9: a staging file swapped right before its removal is kept (identical bytes: %s)", async (same) => {
    const source = png(4, 4);
    const staged = () => `${expected()}.png`;
    const swap = (path: string) => {
      if (basename(path) !== `${NAME}.png`) return;
      real.renameSync(staged(), staged() + ".previous");
      real.writeFileSync(staged(), same ? source : "foreign");
    };
    vi.mocked(unlinkSync).mockImplementationOnce((p) => (swap(String(p)), real.unlinkSync(p)));
    heldSeam.before = (c) => {
      if (c.op === "remove") swap(join(dirname(staged()), String(c.name)));
    };
    try {
      const s = setup({ onPoll: (n, path) => void (n === 1 && real.writeFileSync(`${path}.png`, source)) });
      const r = await s.run();
      expect(r.isError, r.text).toBe(false);
      expect(r.text).toContain("staging file left:");
    } finally {
      heldSeam.before = undefined;
      vi.mocked(unlinkSync).mockReset().mockImplementation(real.unlinkSync);
    }
    expect(readFileSync(staged()).equals(same ? source : Buffer.from("foreign"))).toBe(true);
  });

  it("never upscales, and says when the image is one colour", async () => {
    const data = Buffer.alloc(800 * 600 * 4, 255);
    const r = await setup({ onPoll: writes(".png", encodePng({ width: 800, height: 600, data })) }).run();
    expect([decoded(r).width, decoded(r).height]).toEqual([800, 600]);
    expect(r.text).toContain("returned size: 800x600");
    expect(r.text).toContain("blank: yes (#FFFFFF)");
  });

  it("re-encodes a PNG at its own size, leaving its other chunks only in the published file", async () => {
    const plain = png(4, 3);
    const body = Buffer.from("tEXtComment\0not for the reply", "latin1");
    const extra = Buffer.alloc(body.length + 8);
    extra.writeUInt32BE(body.length - 4, 0);
    body.copy(extra, 4);
    extra.writeUInt32BE(crc32(body), body.length + 4);
    const source = Buffer.concat([plain.subarray(0, -12), extra, plain.subarray(-12)]);
    const r = await setup({ onPoll: writes(".png", source) }).run();
    expect(r.text).toContain("returned size: 4x3");
    const reply = Buffer.from(r.image!.data!, "base64");
    expect(reply.includes("tEXt")).toBe(false);
    expect(decodePng(reply)).toEqual(decodePng(source));
    expect(readFileSync(published()).equals(source)).toBe(true);
  });

  it("converts a 24 bit bottom-up BMP with the same pixels", async () => {
    const r = await setup({ onPoll: writes("", bmp()) }).run();
    expect(r.text).toContain("produced format: BMP");
    expect(r.text).toContain(`name as produced: ${NAME}`);
    expect(r.text).toContain(`saved: ${published(`${STEM}.bmp`)}`);
    expect(readFileSync(published(`${STEM}.bmp`)).equals(bmp())).toBe(true);
    const out = decoded(r);
    expect([...out.data.subarray(0, 4)]).toEqual([255, 0, 0, 255]);
    expect([...out.data.subarray(12, 16)]).toEqual([0, 0, 255, 255]);
  });

  it("makes the image smaller to stay under the reply cap", async () => {
    const r = await setup({ onPoll: writes(".png", png(800, 600)), deps: { maxBase64: png(600, 450).length * 2 } }).run({ maxDimension: 800 });
    expect(r.isError).toBe(false);
    expect(Buffer.from(r.image!.data!, "base64").toString("base64").length).toBeLessThan(png(600, 450).length * 2);
  });

  it("waits until a growing file holds its size", async () => {
    const s = setup({
      onPoll: (n, path) => {
        if (n <= 3) writeFileSync(`${path}.png`, png(n * 100, n * 100));
      },
    });
    const r = await s.run();
    expect(r.text).toContain("captured size: 300x300");
    expect(s.sleep).toHaveBeenCalledTimes(4);
  });

  it.each([319, 3841])("refuses maxDimension %i", async (maxDimension) => {
    const s = setup();
    expect((await s.run({ maxDimension })).isError).toBe(true);
    expect(s.ownership).not.toHaveBeenCalled();
  });

  it.each([320, 3840])("accepts maxDimension %i", async (maxDimension) => {
    const r = await setup({ onPoll: writes(".png", png(4000, 2000)) }).run({ maxDimension });
    expect(r.text).toContain(`returned size: ${maxDimension}x${maxDimension / 2}`);
  });

  it("accepts no other parameter", async () => {
    const s = setup();
    const r = await s.run({ path: "C:\\elsewhere.png" });
    expect(r.isError).toBe(true);
    expect(s.call).not.toHaveBeenCalled();
  });

  it("asks for a random staging file that the handler accepts", async () => {
    const s = setup();
    const server = new McpServer({ name: "t", version: "0" });
    registerCaptureViewport(server, { workbenchHost: "localhost" }, { port: 5775, call: s.call as never, blockingDialog: async () => undefined }, { ownership: s.ownership, home, timeoutMs: 0 });
    const client = new Client({ name: "c", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    await client.callTool({ name: "capture_viewport", arguments: {} });
    await client.callTool({ name: "capture_viewport", arguments: {} });
    await client.close();
    const [first, second] = s.call.mock.calls.map((c) => (c[1] as { path: string }).path);
    expect(dirname(first)).toBe(join(home, "captures", "viewport-staging"));
    expect(basename(first)).toMatch(HANDLER_NAME);
    expect(second).not.toBe(first);
    expect(first.replaceAll("/", "\\").toLowerCase().endsWith(HANDLER_SUFFIX + basename(first))).toBe(true);
  });

  it("has the staging folder suffix and the 32 hex name rule in the handler source", () => {
    const source = real.readFileSync(new URL("../../mod/Scripts/WorkbenchGame/EnfusionMCP/EMCP_WB_Screenshot.c", import.meta.url), "utf8");
    expect(source).toContain(`STAGING_SUFFIX = ${JSON.stringify(HANDLER_SUFFIX)};`);
    expect(source).toContain('name.Length() != 50 || !name.StartsWith("emcp-viewport-") || !name.EndsWith(".png")');
    expect(source).toContain('string hex = "0123456789abcdef";');
    expect(source).toContain("for (int i = 14; i < 46; i++)");
    expect(source).toContain("return normal.EndsWith(STAGING_SUFFIX + name);");
    expect(source).toContain('slashed.Contains("//") || slashed.EndsWith("/")');
  });

  it("has one existence check in the handler source, on the name the engine writes", () => {
    const source = real.readFileSync(new URL("../../mod/Scripts/WorkbenchGame/EnfusionMCP/EMCP_WB_Screenshot.c", import.meta.url), "utf8");
    expect(source.match(/FileIO\.FileExists\(.*\)/g)).toEqual(['FileIO.FileExists(req.path + ".png"))']);
    expect(source).toContain('"File already exists: " + req.path + ".png. Nothing was written."');
  });

  it("publishes under -2 when the name is taken, without replacing it", async () => {
    mkdirSync(join(home, "captures"));
    writeFileSync(published(), "older");
    const source = png(2, 2);
    const r = await setup({ onPoll: writes("", source) }).run();
    const numbered = published(`${STEM}-2.png`);
    expect(r.isError).toBe(false);
    expect(r.text).toContain(`saved: ${numbered}`);
    expect(r.image!.mimeType).toBe("image/png");
    expect([decoded(r).width, decoded(r).height]).toEqual([2, 2]);
    expect(readFileSync(numbered)).toEqual(source);
    expect(readFileSync(published(), "utf8")).toBe("older");
    expectStaging(expected(), source, r.text.split("\n"));
  });

  it("leaves the staging file and says so when it cannot be published", async () => {
    mkdirSync(join(home, "captures"));
    for (let n = 1; n <= 9; n++) writeFileSync(published(`${STEM}${n > 1 ? `-${n}` : ""}.png`), "older");
    const r = await setup({ onPoll: writes("", png(2, 2)) }).run();
    expect(r.isError).toBe(true);
    expect(r.text).toBe(`refused: the screenshot could not be published (${STEM}.png and its numbered copies already exist); the staging file is left at ${expected()}`);
    expect(readFileSync(expected()).equals(png(2, 2))).toBe(true);
    expect(readdirSync(join(home, "captures"))).toHaveLength(10);
  });

  it("does not use a candidate that is another file once opened", async () => {
    vi.mocked(fstatSync).mockImplementation(((fd: number, options: { bigint: true }) => {
      const stat = real.fstatSync(fd, options);
      stat.ino += 1n;
      return stat;
    }) as never);
    const r = await setup({ onPoll: writes("", png(2, 2)) }).run();
    expect(r.image).toBeUndefined();
    expect(r.text).toContain(`- ${expected()}: changed while it was opened or read`);
    expect(readSync).not.toHaveBeenCalled();
  });

  it("does not use a candidate that is a link", async () => {
    const target = join(root, "target");
    mkdirSync(target);
    const r = await setup({
      onPoll: (n, path) => {
        if (n === 1) symlinkSync(target, path, "junction");
      },
    }).run();
    expect(r.text).toContain(`- ${expected()}: not a regular file`);
    expect(openSync).not.toHaveBeenCalled();
  });

  it("decodes and publishes the bytes read from the checked open file", async () => {
    const wanted = png(3, 2);
    vi.mocked(readSync).mockImplementation(((_fd: number, buffer: Buffer) => wanted.copy(buffer)) as never);
    const r = await setup({ onPoll: writes("", Buffer.alloc(wanted.length, 1)) }).run();
    expect(r.text).toContain("captured size: 3x2");
    expect(readFileSync(published()).equals(wanted)).toBe(true);
    expect(vi.mocked(readSync).mock.calls[0][0]).toBe(vi.mocked(fstatSync).mock.calls[0][0]);
    expect(vi.mocked(readFileSync).mock.calls.map((c) => c[0])).not.toContain(expected());
  });

  it("refuses a file over the byte limit without reading it", async () => {
    const s = setup({
      onPoll: (n, path) => {
        if (n !== 1) return;
        writeFileSync(path, "");
        truncateSync(path, 67_174_401);
      },
    });
    const r = await s.run();
    expect([r.isError, r.text]).toEqual([true, `refused: ${expected()} is 67174401 bytes, over the 67,174,400 byte limit`]);
    expect(openSync).not.toHaveBeenCalled();
    expect(readSync).not.toHaveBeenCalled();
    expect(vi.mocked(readFileSync).mock.calls.map((c) => c[0])).not.toContain(expected());
  });

  it("reads an unchanged file that does not decode only once", async () => {
    const s = setup({
      onPoll: writes("", Buffer.from("not an image")),
      deps: { timeoutMs: 4, pollMs: 1 },
    });
    expect((await s.run()).text).toContain(`- ${expected()}: neither a PNG nor a BMP file`);
    expect(s.sleep).toHaveBeenCalledTimes(4);
    expect(readSync).toHaveBeenCalledTimes(1);
  });

  it("reads a file that did not decode again once it changes", async () => {
    const s = setup({
      onPoll: (n, path) => {
        if (n === 1) writeFileSync(path, "not an image");
        if (n === 4) writeFileSync(path, png(2, 2));
      },
    });
    expect((await s.run()).text).toContain("captured size: 2x2");
    expect(readSync).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["captures", "outside the data folder", () => join(root, "elsewhere")],
    ["captures", "the data folder itself", () => home],
    ["captures/viewport-staging", "outside the data folder", () => join(root, "elsewhere")],
    ["captures", "to another folder in the data folder", () => join(home, "addon")],
    ["captures/viewport-staging", "to another folder in the data folder", () => join(home, "addon")],
  ])("refuses a %s folder that leads %s", async (folder, _name, target) => {
    mkdirSync(target(), { recursive: true });
    mkdirSync(dirname(join(home, folder)), { recursive: true });
    symlinkSync(target(), join(home, folder), "junction");
    const s = setup();
    const r = await s.run();
    expect(r.isError).toBe(true);
    expect(r.text).toContain(`${basename(folder)} is a junction, link or other reparse point; nothing was saved`);
    expect(s.call).not.toHaveBeenCalled();
    expect(readdirSync(target()).filter((f) => f !== "captures")).toEqual([]);
  });
});

describe("capture_viewport, a data folder reached through a link (F5)", () => {
  function linkedHome(target: string) {
    mkdirSync(target, { recursive: true });
    const link = join(root, "link");
    rmSync(link, { recursive: true, force: true });
    symlinkSync(target, link, "junction");
    return link;
  }
  const filesUnder = (dir: string) => (readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[]).filter((e) => e.isFile()).map((e) => e.name);

  it.each([".enfusion-mcp", "data"])("F6: refuses a linked home before the screenshot call, including a target named %s", async (target) => {
    const real = join(root, "outside", target);
    const s = setup({ deps: { home: linkedHome(real) } });
    const r = await s.run();
    expect(r.isError).toBe(true);
    expect(r.text).toContain(`${join(root, "link")} is a junction, link or other reparse point`);
    expect(s.call).not.toHaveBeenCalled();
    expect(filesUnder(real)).toEqual([]);
  });
});
