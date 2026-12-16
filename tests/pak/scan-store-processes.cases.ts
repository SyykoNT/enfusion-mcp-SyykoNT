import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { buildScanFixture } from "../fixtures/scan-fixture.js";
import { semantic } from "../fixtures/scan-replies.js";

const entry = fileURLToPath(new URL("./scan-store-process.ts", import.meta.url));

for (const stale of [false, true]) {
  it(`records the two-process store path with ${stale ? "an overdue" : "a current"} lock`, async () => {
    const fx = buildScanFixture();
    const home = mkdtempSync(join(tmpdir(), "emcp-process-store-"));
    const gate = join(fx.root, "gate");
    mkdirSync(gate);
    const children: ReturnType<typeof spawn>[] = [];
    const exits: Promise<unknown>[] = [];
    const start = (role: string) => {
      const result = join(gate, `${role}.reply`);
      const child = spawn(process.execPath, ["--import", "tsx", entry, JSON.stringify({
        role, stale, gate, result, home, config: fx.config,
      })], {
        env: { ...process.env, USERPROFILE: home, HOME: home, ENFUSION_MCP_DATA_DIR: home },
        stdio: ["ignore", "ignore", "pipe"],
      });
      children.push(child);
      let errors = "";
      child.stderr!.setEncoding("utf8").on("data", (s) => { errors += s; });
      const done = new Promise<{ text: string; isError?: boolean }>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (status) => {
          if (status !== 0) reject(new Error(`${role} exited ${status}: ${errors}`));
          else {
            try { resolve(JSON.parse(readFileSync(result, "utf8"))); }
            catch (e) { reject(e); }
          }
        });
      });
      exits.push(done.catch(() => {}));
      return { child, done };
    };
    const mark = (name: string) => join(gate, name);
    const seen = (name: string) => vi.waitFor(() => expect(existsSync(mark(name)), name).toBe(true), 20_000);
    try {
      const first = start("first");
      await seen("first.paused");
      const second = start("second");
      await seen("second.wait");
      expect(first.child.exitCode).toBeNull();
      expect(Number(readFileSync(mark("first.lock"), "utf8"))).toBe(first.child.pid);
      if (stale) {
        await seen("second.lock");
        expect(first.child.exitCode).toBeNull();
        expect(Number(readFileSync(mark("second.lock"), "utf8"))).toBe(second.child.pid);
      } else {
        expect(existsSync(mark("second.lock"))).toBe(false);
      }
      const secondReply = stale ? await second.done : undefined;
      writeFileSync(mark("release"), "");
      const [a, b] = await Promise.all([first.done, secondReply ?? second.done]);
      expect(a.isError || b.isError).toBeFalsy();
      expect(a.text).toMatch(/0 store, 1 built/);
      expect(b.text).toMatch(stale ? /0 store, 1 built/ : /1 store, 0 built/);
      expect(semantic(a.text)).toBe(semantic(b.text));
      expect(a.text).toContain("Packed Scripts/Game/Packed.c:1: FindMe packed");
      expect(readdirSync(join(home, ".enfusion-mcp", "pak-text")).filter((n) => /\.(text|offsets)$/.test(n))).toHaveLength(2);
      console.log(`First ${first.child.pid}, second ${second.child.pid}: ${stale ? "second saw and took the overdue lock while first was live" : "second saw the current lock and read the pair after first built"}`);
    } finally {
      writeFileSync(mark("release"), "");
      for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill();
      await Promise.all(exits);
      rmSync(home, { recursive: true, force: true });
      rmSync(fx.root, { recursive: true, force: true });
    }
  }, 60_000);
}
