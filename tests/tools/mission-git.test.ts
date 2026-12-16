import { describe, it, expect, vi, afterAll } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../src/config.js";
import { changedWorld, formatMissionGit, integrationOf, missionGit, registerMissionGit } from "../../src/tools/mission-git.js";
import { CRF_GUID, LOBBY_GUID } from "../../src/utils/coalition-paths.js";
import { makeProjects, write } from "../coalition/fixture.js";
import { turn } from "../turn.js";

const root = mkdtempSync(join(tmpdir(), "mission-git-"));
const realTemp = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
process.env.TEMP = process.env.TMP = process.env.TMPDIR = root;
afterAll(() => {
  for (const [k, v] of Object.entries(realTemp)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(root, { recursive: true, force: true });
}, 120_000);

const myGames = mkdtempSync(join(root, "mygames-"));
vi.mock("../../src/utils/game-paths.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/utils/game-paths.js")>()),
  myGamesDir: () => myGames,
}));

const hasGit = spawnSync("git", ["--version"]).status === 0;
const git = (dir: string, ...a: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });

function setup() {
  const fx = makeProjects();
  const origin = join(fx.root, "..", `${fx.root.split(/[\\/]/).pop()}-origin.git`);
  execFileSync("git", ["init", "-q", "--bare", origin]);
  git(fx.crf, "init", "-q", "-b", "release");
  git(fx.crf, "add", ".");
  git(fx.crf, "commit", "-q", "-m", "release");
  git(fx.crf, "remote", "add", "origin", origin);
  git(fx.crf, "push", "-q", "origin", "release");
  git(fx.crf, "fetch", "-q", "origin");
  git(fx.crf, "checkout", "-q", "-b", "mission/test");
  return { ...fx, origin };
}
const state = (dir: string) => [git(dir, "--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=all"), git(dir, "show-ref"), statSync(join(dir, ".git", "index")).mtimeMs, statSync(join(dir, ".git", "FETCH_HEAD")).mtimeMs].join("|");

describe.skipIf(!hasGit)("mission_git", { timeout: 120_000 }, () => {
  it("resolves integration from upstream, unambiguous shared history, or an explicit ref", () => {
    const home = mkdtempSync(join(root, "git-home-"));
    const global = join(home, "empty");
    writeFileSync(global, "");
    for (const [key, value] of Object.entries({ HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_COUNT: undefined, GIT_CONFIG_PARAMETERS: undefined })) vi.stubEnv(key, value);
    try {
      const fx = setup();
      const check = (ref?: string) => integrationOf(missionGit(fx.config), ref);
      git(fx.crf, "checkout", "-qb", "task/1-x");
      expect(check()).toEqual({ status: "not run", detail: "no mission/* branch shares commits with HEAD beyond origin/release; pass integrationBranch" });
      git(fx.crf, "commit", "--allow-empty", "-m", "mission");
      git(fx.crf, "branch", "-f", "mission/test");
      expect(check()).toMatchObject({ status: "pass", ref: "mission/test", branch: "mission/test", behind: 0, ahead: 0 });
      git(fx.crf, "push", "origin", "mission/test");
      git(fx.crf, "fetch", "origin");
      expect(check()).toMatchObject({ status: "pass", ref: "mission/test", detail: expect.stringContaining("mission/test, origin/mission/test") });
      git(fx.crf, "branch", "mission/second");
      expect(check()).toMatchObject({ status: "not run", detail: expect.stringMatching(/mission\/second.*mission\/test.*pass integrationBranch/) });
      git(fx.crf, "branch", "--set-upstream-to=origin/mission/test");
      expect(check()).toMatchObject({ status: "pass", ref: "origin/mission/test", detail: "branch upstream" });
      expect(check("mission/second")).toMatchObject({ status: "pass", ref: "mission/second" });
      expect(check("origin/mission/test")).toMatchObject({ status: "pass", ref: "origin/mission/test", branch: "mission/test" });
      git(fx.crf, "branch", "feature/mission/impostor");
      for (const ref of ["release", "task/1-x", "feature/mission/impostor"]) expect(check(ref)).toEqual({ status: "fail", detail: "CI runs Mission QA only on mission/ branches" });
      for (const ref of ["--output=x", "does-not-exist"]) expect(check(ref)).toMatchObject({ status: "not run", detail: `${ref} does not resolve to a commit` });
      git(fx.crf, "branch", "-D", "mission/second");
      git(fx.crf, "checkout", "--detach");
      expect(check()).toMatchObject({ status: "pass", ref: "mission/test" });
    } finally { vi.unstubAllEnvs(); }
  });
  it("clean mission branch: nothing ahead or behind, no files, no warnings, and nothing changes in the clone", async () => {
    const fx = setup();
    await turn();
    const before = state(fx.crf);
    await turn();
    const r = missionGit(fx.config);
    expect(r).toMatchObject({ branch: "mission/test", base: "origin/release", ahead: 0, behind: 0, files: [], warnings: [], fetched: false });
    expect(r.fetchedAt).not.toBeNull();
    await turn();
    expect(state(fx.crf)).toBe(before);
    expect(formatMissionGit(r)).toContain("- Against origin/release (");
  });

  it("reads a clone reached through a link: git names the real folder, which is still the clone's own", () => {
    const fx = setup();
    const link = join(fx.root, "crf-link");
    symlinkSync(fx.crf, link, "junction");
    expect(missionGit(fx.config, { crfPath: link })).toMatchObject({ branch: "mission/test", ahead: 0, behind: 0 });
  });

  it("groups committed, uncommitted and untracked changes and warns on handlers, outside files, world without .conf, bad .conf and missing metas", async () => {
    const fx = setup();
    await turn();
    write(fx.crf, "Worlds/Test/New.ent", "SubScene {\n}\n");
    write(fx.crf, "Configs/Gearscripts/Custom/Me/GS.conf", "COA_GearScriptConfig {\n}\n");
    write(fx.crf, "Configs/Gearscripts/Custom/Me/GS.conf.meta", 'MetaFileClass {\n Name "{1234567890ABCDEF}Configs/Gearscripts/Custom/Me/GS.conf"\n}\n');
    git(fx.crf, "add", ".");
    git(fx.crf, "commit", "-q", "-m", "mission");
    write(fx.crf, "Missions/Test/Other.conf", 'SCR_MissionHeader {\n World "{8000000000000002}Worlds/Test/Gone.ent"\n}\n');
    write(fx.crf, "Scripts/WorkbenchGame/EnfusionMCP/EMCP_WB_Ping.c", "class A {}\n");
    write(fx.crf, "Scripts/Game/Framework.c", "class B {}\n");
    await turn();
    const r = missionGit(fx.config);
    expect(r.ahead).toBe(1);
    const where = Object.fromEntries(r.files.map((f) => [f.path, `${f.group} ${f.status} ${f.where.join("+")}`]));
    expect(where).toEqual({
      "Worlds/Test/New.ent": "world A committed",
      "Configs/Gearscripts/Custom/Me/GS.conf": "gearscripts A committed",
      "Configs/Gearscripts/Custom/Me/GS.conf.meta": "gearscripts A committed",
      "Missions/Test/Other.conf": "conf M uncommitted",
      "Scripts/WorkbenchGame/EnfusionMCP/EMCP_WB_Ping.c": "other A untracked",
      "Scripts/Game/Framework.c": "other A untracked",
    });
    expect(r.warnings).toEqual([
      "MCP handler files in the change: Scripts/WorkbenchGame/EnfusionMCP/EMCP_WB_Ping.c (run wb_cleanup; never commit them)",
      "Files outside the mission folders (Worlds, Missions, Configs/Gearscripts, Prefabs): Scripts/Game/Framework.c",
      "World Worlds/Test/New.ent has no mission .conf in Missions/ (plugin 6 not run?)",
      "Missions/Test/Other.conf points at Worlds/Test/Gone.ent, which does not exist",
      "New resources without a .meta: Worlds/Test/New.ent (register them in Workbench)",
    ]);
    expect(formatMissionGit(r)).toContain("### World and layers (1)\n- A Worlds/Test/New.ent (committed)");
  });

  it("behind release: counts as of the last fetch until fetch: true", async () => {
    const fx = setup();
    await turn();
    const other = mkdtempSync(join(root, "other-"));
    execFileSync("git", ["clone", "-q", "-b", "release", fx.origin, other]);
    write(other, "Missions/Test/New.conf", "SCR_MissionHeader {\n}\n");
    git(other, "add", ".");
    git(other, "commit", "-q", "-m", "someone else");
    git(other, "push", "-q", "origin", "release");
    await turn();
    expect(missionGit(fx.config).behind).toBe(0);
    await turn();
    const r = missionGit(fx.config, { fetch: true });
    expect(r).toMatchObject({ behind: 1, fetched: true });
    expect(r.warnings).toContain("1 commits behind origin/release: update the branch from release before you push");
  });

  it("changedWorld: a changed layer counts for its world; none or several asks for world", async () => {
    const fx = setup();
    await turn();
    expect(() => changedWorld(missionGit(fx.config))).toThrow("No world changed against origin/release: pass world.");
    await turn();
    write(fx.crf, "Worlds/Test/Author_TVT_Fixture_Layers/PROPS.layer", "GenericEntity {\n}\n");
    expect(changedWorld(missionGit(fx.config))).toBe("Worlds/Test/Author_TVT_Fixture.ent");
    await turn();
    write(fx.crf, "Worlds/Test/Second.ent", "SubScene {\n}\n");
    expect(() => changedWorld(missionGit(fx.config))).toThrow(/^Several worlds changed/);
  });

  it("refuses a Workshop copy of CRF: it needs a clone to read the branch", () => {
    const ws = mkdtempSync(join(root, "ws-"));
    for (const [name, version] of [[`COALITIONFramework-CRF_${CRF_GUID}`, "1.8.19"], [`COALITIONLobby_${LOBBY_GUID}`, "2.0.10"]]) {
      mkdirSync(join(ws, "workshop", name), { recursive: true });
      writeFileSync(join(ws, "workshop", name, "ServerData.json"), `{"name":"x","revision":{"version":"${version}"}}`);
    }
    mkdirSync(join(ws, "projects"));
    const config = { projectPath: join(ws, "projects"), workshopPath: join(ws, "workshop") } as Config;
    expect(() => missionGit(config)).toThrow(/^mission_git needs a CRF clone: it reads the branch with git \(found Workshop 1\.8\.19 \(/);
  });

  it("warns on a branch that is not mission/<name>", () => {
    const fx = setup();
    git(fx.crf, "checkout", "-q", "release");
    expect(missionGit(fx.config).warnings).toEqual(["Branch release is not mission/<name>: CRF's Mission QA checklist job runs only on mission/ branches (validate.yml)"]);
  });

  it("never passes base to git as typed: an option-like or unknown base is an error and writes nothing", async () => {
    const fx = setup();
    const out = mkdtempSync(join(root, "base-"));
    let h: (a: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }> = async () => ({ content: [] });
    registerMissionGit({ registerTool: (_n: string, _d: unknown, f: typeof h) => { h = f; } } as unknown as McpServer, fx.config);
    for (const base of [`--output=${join(out, "PWNED")}`, "nope"]) {
      const r = await h({ base });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toBe(`${base} is not a commit in ${fx.crf}. Fetch release first (fetch: true) or pass base.`);
    }
    expect(readdirSync(out)).toEqual([]);
    expect(existsSync(join(fx.crf, "PWNED"))).toBe(false);
    expect(JSON.parse((await h({ base: "release", format: "json" })).content[0].text).base).toBe("release");
  });
});
