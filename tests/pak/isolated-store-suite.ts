import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const tree = fileURLToPath(new URL("../../", import.meta.url));
const realStore = join(userInfo().homedir, ".enfusion-mcp", "pak-text");

function listing() {
  let names: string[];
  try {
    names = readdirSync(realStore).sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  return names.map((name) => {
    const { size, mtimeNs } = lstatSync(join(realStore, name), { bigint: true });
    return `${name} | ${size} | ${mtimeNs}`;
  });
}

export async function isolatedStoreSuite(url: string, register: () => Promise<unknown>) {
  const file = fileURLToPath(url);
  if (process.env.MCP_TEST_STORE_SUITE === file) {
    const home = process.env.USERPROFILE;
    expect(home).toBeTruthy();
    expect(home).not.toBe(userInfo().homedir);
    expect(process.env.HOME).toBe(home);
    expect(homedir()).toBe(home);
    expect(dirname(home!)).toBe(resolve(tmpdir()));
    beforeAll(async () => {
      const { MCP_HOME } = await vi.importActual<typeof import("../../src/config.js")>("../../src/config.js");
      const { assertTemporaryStorePath } = createRequire(import.meta.url)("./store-write-guard.cjs");
      expect(MCP_HOME).toBe(join(home!, ".enfusion-mcp"));
      assertTemporaryStorePath(MCP_HOME);
      assertTemporaryStorePath(resolve(MCP_HOME, "pak-text"));
    });
    console.log(`Disposable OS home: ${home}`);
    await register();
    return;
  }

  it("passes with a disposable OS home and leaves the real text store untouched", async () => {
    const before = listing();
    const home = mkdtempSync(join(tmpdir(), "emcp-suite-home-"));
    const audit = join(home, "store-path-violations.txt");
    const preload = fileURLToPath(new URL("./store-write-guard.cjs", import.meta.url)).replaceAll("\\", "/");
    try {
      const env = {
        ...process.env, HOME: home, USERPROFILE: home, ENFUSION_MCP_DATA_DIR: home, MCP_TEST_STORE_SUITE: file,
        MCP_TEST_STORE_AUDIT: audit, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require="${preload}"`.trim(),
      };
      const child = spawn(process.execPath, [
        join(tree, "node_modules", "vitest", "vitest.mjs"), "run", "--no-file-parallelism", "--environment", "node", file,
      ], { cwd: tree, env, stdio: ["ignore", "pipe", "pipe"], timeout: 540_000 });
      let output = "";
      child.stdout.setEncoding("utf8").on("data", (s) => { output += s; });
      child.stderr.setEncoding("utf8").on("data", (s) => { output += s; });
      const status = await new Promise<number | null>((done, fail) => {
        child.once("error", fail);
        child.once("close", done);
      });
      console.log(output);
      if (existsSync(audit)) throw Error(readFileSync(audit, "utf8"));
      expect(status, output).toBe(0);
    } finally {
      try {
        expect(listing(), "Real pak text store changed; stop the run").toEqual(before);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }
  }, 550_000);
}
