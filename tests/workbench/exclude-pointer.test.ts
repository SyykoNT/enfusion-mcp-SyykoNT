import { describe, it, expect, afterAll, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { rmSync } from "../helpers/rm-tree.js";

const reads = vi.hoisted(() => ({ file: "", answers: [] as string[] }));
vi.mock("node:fs", async (orig) => {
  const m = await orig<typeof import("node:fs")>();
  return {
    ...m,
    readFileSync: ((...a: Parameters<typeof m.readFileSync>) =>
      reads.answers.length && resolve(String(a[0])).toLowerCase() === reads.file ? reads.answers.shift()! : m.readFileSync(...a)) as typeof m.readFileSync,
  };
});
vi.mock("../../src/utils/held-files.js", async (orig) => (await import("../helpers/held-by-looks.js")).heldWhereItCan(orig));
const { excludeHandlersFromGit } = await import("../../src/workbench/client.js");

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "emcp-ptr-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const g = (dir: string, ...a: string[]) =>
  execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=", ...a], { encoding: "utf-8" });

function linkedTree(name: string) {
  const repo = join(root, name);
  const tree = join(root, `${name}-wt`);
  mkdirSync(repo);
  writeFileSync(join(repo, "addon.gproj"), 'GameProject {\n ID "A"\n GUID "2222222222222222"\n}\n');
  g(repo, "init", "-q");
  g(repo, "add", "-A");
  g(repo, "commit", "-q", "--no-verify", "-m", "init");
  g(repo, "worktree", "add", "-q", "-b", name, tree);
  return { repo, tree, pointer: readFileSync(join(tree, ".git"), "utf-8"), exclude: join(repo, ".git", "info", "exclude") };
}

describe.skipIf(spawnSync("git", ["--version"]).status !== 0)("the git exclude of a linked work tree", () => {
  it("G3: a pointer that changes between two reads never authorizes another repo's exclude", async () => {
    const own = linkedTree("own");
    const other = linkedTree("other");
    const before = existsSync(other.exclude) ? readFileSync(other.exclude, "utf-8") : "";
    rmSync(join(own.tree, ".git"));
    writeFileSync(join(own.tree, ".git"), other.pointer);
    reads.file = join(own.tree, ".git").toLowerCase();
    reads.answers = [own.pointer, other.pointer];
    const said = await excludeHandlersFromGit(own.tree).then(String, (e: Error) => e.message);
    reads.answers = [];
    expect(said).not.toMatch(/^Added /);
    expect(existsSync(other.exclude) ? readFileSync(other.exclude, "utf-8") : "").toBe(before);
  });
});
