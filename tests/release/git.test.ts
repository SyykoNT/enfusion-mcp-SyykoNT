import { describe, it, expect, vi, afterAll, afterEach, beforeEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitFailure, gitState, hooksDir, originUrl, stagedPaths, stagedStartsWithBom } from "../../src/release/git.js";
import { checkGit } from "../../src/release/checks.js";
import { turn } from "../turn.js";

const hasGit = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const root = mkdtempSync(join(tmpdir(), "emcp-git-"));
const realGitEnv = { GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL };
const noConfig = join(mkdtempSync(join(root, "gitcfg-")), "empty");
writeFileSync(noConfig, "");
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CONFIG_GLOBAL = noConfig;
afterAll(() => {
  for (const [k, v] of Object.entries(realGitEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(root, { recursive: true, force: true });
}, 120_000);

describe("gitFailure", () => {
  it("names git's first stderr line, else the first line of the error message", () => {
    expect(gitFailure({ stderr: Buffer.from("fatal: bad object\nhint: more\n"), message: "Command failed" })).toBe("fatal: bad object");
    expect(gitFailure({ stderr: "", message: "spawnSync git ENOBUFS\nextra" })).toBe("spawnSync git ENOBUFS");
    expect(gitFailure("plain")).toBe("plain");
  });
});

describe.skipIf(!hasGit)("release git helpers (temp repo)", { timeout: 120_000 }, () => {
  const dir = mkdtempSync(join(root, "relgit-"));
  const g = (...a: string[]) => execFileSync("git", ["-C", dir, ...a], { stdio: "ignore" });
  g("init", "-q");
  writeFileSync(join(dir, ".gitignore"), "Scripts/WorkbenchGame/EnfusionMCP/\n");
  mkdirSync(join(dir, "Scripts", "WorkbenchGame", "EnfusionMCP"), { recursive: true });
  mkdirSync(join(dir, "Scripts", "Game"), { recursive: true });
  writeFileSync(join(dir, "Scripts", "WorkbenchGame", "EnfusionMCP", "EMCP_WB_Ping.c"), "class X {}\n");
  writeFileSync(join(dir, "Scripts", "Game", "Bom File.c"), "﻿class B {}\n");
  writeFileSync(join(dir, "Scripts", "Game", "Clean.c"), "class C {}\n");
  g("add", "-f", "Scripts/WorkbenchGame/EnfusionMCP/EMCP_WB_Ping.c");
  g("add", "Scripts/Game");

  it("lists staged paths, force-added and with spaces", () => {
    expect(stagedPaths(dir).sort()).toEqual(["Scripts/Game/Bom File.c", "Scripts/Game/Clean.c", "Scripts/WorkbenchGame/EnfusionMCP/EMCP_WB_Ping.c"]);
  });

  it("reads the staged blob's first bytes", () => {
    expect(stagedStartsWithBom(dir, "Scripts/Game/Bom File.c")).toBe(true);
    expect(stagedStartsWithBom(dir, "Scripts/Game/Clean.c")).toBe(false);
  });

  it("finds the hooks folder and origin", () => {
    expect(hooksDir(dir).replace(/\\/g, "/")).toMatch(/\.git\/hooks$/);
    expect(originUrl(dir)).toBeNull();
    g("remote", "add", "origin", "https://github.com/SyykoNT/x.git");
    expect(originUrl(dir)).toBe("https://github.com/SyykoNT/x.git");
  });
});

describe.skipIf(!hasGit)("gitState and checkGit (temp repos)", { timeout: 120_000 }, () => {
  beforeEach(() => vi.stubEnv("ENFUSION_TEXT_STYLE", "strict"));
  afterEach(() => vi.unstubAllEnvs());
  const repo = () => {
    const d = mkdtempSync(join(root, "gitstate-"));
    execFileSync("git", ["-C", d, "init", "-q"], { stdio: "ignore" });
    return d;
  };
  const g = (d: string, ...a: string[]) => execFileSync("git", ["-C", d, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { stdio: "ignore" });

  it("G1 modified and untracked resources, G2 tracked handler and rdb, G3, G4, G5 and G6", () => {
    const d = repo();
    mkdirSync(join(d, "Scripts", "WorkbenchGame", "EnfusionMCP"), { recursive: true });
    writeFileSync(join(d, "Scripts", "WorkbenchGame", "EnfusionMCP", "EMCP_WB_Ping.c"), "class X {}\n");
    writeFileSync(join(d, "resourceDatabase.rdb"), "rdb");
    writeFileSync(join(d, "A.et"), "GenericEntity {\n}\n");
    g(d, "add", ".");
    g(d, "commit", "-q", "--no-verify", "-m", "first\n\nCo-Authored-By: Claude <noreply@anthropic.com>");
    writeFileSync(join(d, "A.et"), "GenericEntity {\n m_x 1\n}\n");
    writeFileSync(join(d, "New.conf"), "X {\n}\n");
    writeFileSync(join(d, "notes.txt"), "not a resource");
    const s = gitState(d);
    expect(s).toMatchObject({ repo: true, unborn: false, upstream: null, ahead: 1, ignoresHandlers: false, hasCommitMsgHook: false });
    expect(s.trackedForbidden.sort()).toEqual(["Scripts/WorkbenchGame/EnfusionMCP/EMCP_WB_Ping.c", "resourceDatabase.rdb"]);
    const f = checkGit(s);
    expect(f.map((x) => `${x.id} ${x.level}`)).toEqual(["G1 blocker", "G1 blocker", "G2 blocker", "G3 warning", "G4 warning", "G5 blocker", "G6 info"]);
    expect(f[0].message).toBe("1 staged or modified tracked files: A.et");
    expect(f[1].message).toBe("1 untracked resource files: New.conf");
    expect(f[6].message).toMatch(/no upstream; 1 commits on no remote branch/);
  });

  it("G5 blocks an AI line, author or committer; a human co-author and the bare word Claude pass", async () => {
    const d = repo();
    const commit = (msg: string, author?: string, committer?: [string, string]) =>
      execFileSync("git", ["-C", d, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--no-verify", "--allow-empty", "-m", msg, ...(author ? ["--author", author] : [])], {
        stdio: "ignore",
        env: { ...process.env, ...(committer ? { GIT_COMMITTER_NAME: committer[0], GIT_COMMITTER_EMAIL: committer[1] } : {}) },
      });
    commit("human co-author\n\nCo-authored-by: Jane Doe <12345+janedoe@users.noreply.github.com>");
    commit("Thanks to Claude for the review");
    commit("codex line\n\nCo-authored-by: Codex <noreply@openai.com>");
    await turn();
    commit("jules author", "google-labs-jules[bot] <161369871+google-labs-jules[bot]@users.noreply.github.com>");
    commit("aider author", "Jane (aider) <jane@example.com>");
    commit("ai committer", undefined, ["Claude Code", "noreply@anthropic.com"]);
    await turn();
    const hits = gitState(d).aiMessages;
    expect(hits).toHaveLength(4);
    expect(hits[0]).toMatch(/ ai committer: committer noreply@anthropic\.com$/);
    expect(hits[1]).toMatch(/ aider author: author Jane \(aider\)$/);
    expect(hits[2]).toMatch(/ jules author: author 161369871\+google-labs-jules\[bot\]@users\.noreply\.github\.com$/);
    expect(hits[3]).toMatch(/ codex line: matched "Co-authored-by: Codex <noreply@openai\.com>"$/);
    await turn();
    const g5 = checkGit(gitState(d)).find((x) => x.id === "G5")!;
    expect(g5).toMatchObject({ level: "blocker" });
    expect(g5.message).toMatch(/^4 unpushed commits carry AI tool attribution: /);
    expect(g5.fix).toContain("Human Co-Authored-By lines are fine");
  });

  it("a 0x1E byte in a message neither throws nor hides an AI trailer after it", () => {
    const d = repo();
    execFileSync("git", ["-C", d, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--no-verify", "--allow-empty", "-m", "odd\x1eby design\n\nCo-authored-by: Codex <noreply@openai.com>"], { stdio: "ignore" });
    execFileSync("git", ["-C", d, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--no-verify", "--allow-empty", "-m", "plain"], { stdio: "ignore" });
    const hits = gitState(d).aiMessages;
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatch(/ odd\x1eby design: matched "Co-authored-by: Codex <noreply@openai\.com>"$/);
  });

  it("a message over 1 MiB is still scanned, and a failed scan is a G5 blocker, not a clean result", () => {
    const d = repo();
    const big = join(mkdtempSync(join(root, "big-")), "big.txt");
    writeFileSync(big, `${"x".repeat(79)}\n`.repeat(14_000) + "\nCo-authored-by: Codex <noreply@openai.com>\n");
    try {
      execFileSync("git", ["-C", d, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--no-verify", "--allow-empty", "-F", big], { stdio: "ignore" });
    } finally {
      rmSync(big, { force: true });
    }
    const s = gitState(d);
    expect(s.scanError).toBeUndefined();
    expect(s.aiMessages).toHaveLength(1);
    expect(s.aiMessages[0]).toMatch(/matched "Co-authored-by: Codex <noreply@openai\.com>"$/);

    const failed = checkGit({ ...s, aiMessages: [], scanError: "spawnSync git ENOBUFS" }).find((x) => x.id === "G5")!;
    expect(failed).toMatchObject({ level: "blocker" });
    expect(failed.message).toBe("Unpushed commit messages could not be scanned for AI attribution: spawnSync git ENOBUFS");
  });

  it("a .git that git refuses throws, with git's reason, instead of reading as not a repo", () => {
    const d = repo();
    execFileSync("git", ["-C", d, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "one"], { stdio: "ignore" });
    vi.stubEnv("GIT_TEST_ASSUME_DIFFERENT_OWNER", "1");
    try {
      expect(() => gitState(d)).toThrow(/git cannot read the repo in .*: .*(dubious ownership|safe\.directory)/s);
    } finally {
      vi.unstubAllEnvs();
    }
    writeFileSync(join(d, ".git", "HEAD"), "not a ref\n");
    expect(() => gitState(d)).toThrow(/git cannot read the repo/);
    expect(checkGit(gitState(mkdtempSync(join(root, "nogit2-")))).map((x) => x.id)).toEqual(["G6"]);
  });

  it("a clean repo with ignore rule and hook gives only G6; an unborn repo says no commit yet", async () => {
    const d = repo();
    writeFileSync(join(d, ".gitignore"), "Scripts/WorkbenchGame/EnfusionMCP/\n");
    expect(hooksDir(d)).toBe(join(d, ".git", "hooks"));
    writeFileSync(join(hooksDir(d), "commit-msg"), "#!/bin/sh\n");
    expect(checkGit(gitState(d)).map((x) => x.message)).toEqual(["No commit yet"]);
    await turn();
    g(d, "add", ".");
    g(d, "commit", "-q", "-m", "clean");
    await turn();
    expect(checkGit(gitState(d)).map((x) => x.id)).toEqual(["G6"]);
  });

  it("gitBase: an option-like value writes nothing and is reported as unknown; a real ref sets the range", async () => {
    const d = repo();
    writeFileSync(join(d, "A.et"), "GenericEntity {\n}\n");
    g(d, "add", ".");
    g(d, "commit", "-q", "--no-verify", "-m", "one");
    g(d, "commit", "-q", "--no-verify", "--allow-empty", "-m", "two\n\nCo-Authored-By: Claude <noreply@anthropic.com>");
    await turn();
    const out = mkdtempSync(join(root, "gitbase-"));
    for (const base of [`--output=${join(out, "PWNED")}`, "-p", "nope"]) {
      await turn();
      const s = gitState(d, base);
      expect(readdirSync(out)).toEqual([]);
      expect(s.aiMessages).toEqual([]);
      expect(checkGit(s).filter((x) => x.id === "G6").map((x) => x.message)).toEqual([`gitBase ${JSON.stringify(base)} is not a commit in this repo: commit messages not scanned`, `Branch ${s.branch}`]);
    }
    await turn();
    expect(gitState(d, "HEAD~1")).toMatchObject({ ahead: 1, note: undefined });
    await turn();
    expect(gitState(d, "HEAD~1").aiMessages).toHaveLength(1);
  });

  it("G6 only, git checks skipped, outside a repo or inside a parent repo", () => {
    const plain = mkdtempSync(join(root, "nogit-"));
    expect(checkGit(gitState(plain))[0].message).toMatch(/Not a git repository/);
    const d = repo();
    mkdirSync(join(d, "Sub"));
    expect(checkGit(gitState(join(d, "Sub")))[0].message).toMatch(/not a repo of its own/);
  });
});
