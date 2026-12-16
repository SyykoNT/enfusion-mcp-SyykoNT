import { describe, it, expect, afterAll } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { buildScanFixture } from "../fixtures/scan-fixture.js";
import { runReplies, semantic } from "../fixtures/scan-replies.js";
import { serverEnv, storeFolder, withHome, withStdioServer } from "../fixtures/stdio-server.js";
import { classify } from "./pak-search-complete.js";

const tree = resolve(__dirname, "..", "..");
const fx = buildScanFixture();
afterAll(() => rmSync(fx.root, { recursive: true, force: true }));

describe("pak text search over stdio", () => {
  it("matches the final replies from before the scan worker", async () => {
    const golden = JSON.parse(readFileSync(join(tree, "tests", "fixtures", "golden", "pak-text-replies.json"), "utf-8"));
    expect(await withStdioServer(tree, fx, runReplies)).toEqual(golden);
  }, 120_000);

  it("returns the unchanged missing game folder error", async () => {
    const missing = { ...fx, config: { ...fx.config, gamePath: join(fx.root, "missing-game") } };
    await withStdioServer(tree, missing, async (call, store) => {
      const r = await call("pak_search_text", { stack: "vanilla", query: "FindMe" });
      const roots = [fx.config.projectPath, fx.config.projectPath, fx.config.workshopPath].join(", ");
      expect(r).toEqual({
        isError: true,
        text: `No addon "vanilla" under ${roots}; known projects: Loose, Loose (or a title, an ID, a GUID, a Workshop folder name, a folder path, a .gproj path, or "vanilla")`,
      });
      expect(existsSync(store)).toBe(false);
    });
  });

  it("does not ignore differences between dash characters", () => {
    expect(semantic("hit - something")).not.toBe(semantic("hit \u2013 something"));
    expect(semantic("hit - something")).not.toBe(semantic("hit \u2014 something"));
  });

  it("removes its temp home when the preflight or client body fails", async () => {
    for (const badTree of [join(tree, "no-such-folder"), tree]) {
      let home = "";
      await expect(withStdioServer(badTree, fx, async () => { throw new Error("stop"); }, (h) => { home = h; })).rejects.toThrow();
      expect(home).not.toBe("");
      expect(existsSync(home)).toBe(false);
    }
  }, 120_000);

  it("exits without help when stdin closes after a worker-backed search", async () => {
    await withHome(async (home) => {
      const env = serverEnv(fx, home);
      const store = storeFolder(tree, env, home);
      const child = spawn(process.execPath, ["--import", "tsx", join(tree, "src", "index.ts")], { cwd: tree, env, stdio: ["pipe", "pipe", "ignore"] });
      const exit = once(child, "exit");
      const lines = createInterface({ input: child.stdout });
      const send = (m: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
      const reply = async (id: number, method: string, params: object) => {
        const received = new Promise<any>((resolve, reject) => {
          const line = (text: string) => {
            const value = JSON.parse(text);
            if (value.id === id) { lines.off("line", line); resolve(value); }
          };
          lines.on("line", line);
          void exit.then(() => reject(new Error(`child exited before reply ${id}`)), reject);
        });
        send({ id, method, params });
        return await received;
      };
      const killAfter = setTimeout(() => child.kill(), 30_000);
      try {
        await reply(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "text", version: "0" } });
        send({ method: "notifications/initialized" });
        const { result } = await reply(2, "tools/call", { name: "pak_search_text", arguments: { query: "FindMe", stack: "vanilla" } });
        expect(classify({ text: result.content[0].text, isError: result.isError }, 1)).toEqual({ kind: "complete" });
        expect(result.content[0].text).toContain("FindMe in the game");
        expect(existsSync(store)).toBe(true);
        child.stdin.end();
        expect((await exit)[0]).toBe(0);
      } finally {
        clearTimeout(killAfter);
        lines.close();
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await exit;
      }
    });
  }, 120_000);
});
