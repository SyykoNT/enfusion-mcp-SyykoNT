import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { dirname, join, sep } from "node:path";
import { tmpdir } from "node:os";
import type { Config } from "../../src/config.js";

const root = mkdtempSync(join(tmpdir(), "emcp-coa-"));
const myGames = join(root, "My Games");
vi.mock("../../src/utils/game-paths.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/utils/game-paths.js")>()),
  myGamesDir: () => myGames,
}));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, lstatSync: vi.fn(fs.lstatSync), readFileSync: vi.fn(fs.readFileSync) };
});
const { resolveCoalitionRoots, resolveCoalitionReadRoots, fileRevision, CRF_GUID, LOBBY_GUID } = await import("../../src/utils/coalition-paths.js");

const projects = join(root, "projects");
const empty = join(root, "empty-projects");
const workshop = join(root, "workshop");
const guideCrf = join(myGames, "ArmaReforgerWorkbench", "Projects", "Coalition-Reforger-Framework");

function makeCrf(dir: string) {
  mkdirSync(join(dir, "Tools", "Validation"), { recursive: true });
  writeFileSync(join(dir, "Tools", "Validation", "validate_mission.py"), "");
}
function makeWorkshop(name: string, version: string) {
  mkdirSync(join(workshop, name), { recursive: true });
  writeFileSync(join(workshop, name, "ServerData.json"), `﻿{"name":"x","revision":{"version":"${version}"}}`);
}

beforeAll(() => {
  mkdirSync(join(projects, "AAA-NotCrf"), { recursive: true });
  makeCrf(join(projects, "CrfClone"));
  makeCrf(join(projects, "CrfOther"));
  mkdirSync(join(projects, "COALITION-Lobby"));
  writeFileSync(join(projects, "COALITION-Lobby", "addon.gproj"), `GameProject {\n GUID "${LOBBY_GUID}"\n}\n`);
  mkdirSync(empty);
  makeCrf(join(root, "outside"));
  makeWorkshop(`COALITIONFramework-CRF_${CRF_GUID}`, "1.8.19");
  makeWorkshop(`COALITIONLobby_${LOBBY_GUID}`, "2.0.10");
  mkdirSync(join(workshop, "SomeOtherMod_1111111111111111"));
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

const cfg = (defaultMod?: string, projectPath = projects) => ({ projectPath, defaultMod, workshopPath: workshop }) as Config;
const where = (r: ReturnType<typeof resolveCoalitionRoots>) => [r.crf.kind, r.crf.root, r.lobby.kind, r.lobby.root];

describe("Coalition read roots", () => {
  const temp = () => mkdtempSync(join(root, "reader-"));
  const put = (p: string, text: string) => {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
  };
  const identity = (dir: string, guid: string) => put(join(dir, "addon.gproj"), `GameProject {\n GUID "${guid}"\n}\n`);
  function outside() {
    const dir = temp();
    const crf = join(dir, "arbitrary-crf"), lobby = join(dir, "arbitrary-lobby");
    makeCrf(crf);
    identity(crf, CRF_GUID);
    identity(lobby, LOBBY_GUID);
    return { dir, crf, lobby };
  }

  it("keeps trusted explicit roots without a folder-name or GUID requirement", () => {
    const r = resolveCoalitionReadRoots(cfg(), join(projects, "CrfOther"));
    expect([r.crf.tier, r.lobby.tier]).toEqual(["trusted", "trusted"]);
    expect(r.lobby.root).toBe(join(projects, "COALITION-Lobby"));
  });

  it("uses a unique GUID sibling, prefers the named sibling, and gives explicit or ambiguous paths a reply", () => {
    const { dir, crf, lobby } = outside();
    const r = resolveCoalitionReadRoots(cfg(), crf);
    expect([r.crf.tier, r.lobby.tier, r.lobby.root]).toEqual(["data-only", "data-only", lobby]);
    identity(join(dir, "another"), LOBBY_GUID);
    expect(() => resolveCoalitionReadRoots(cfg(), crf)).toThrow(/another.*arbitrary-lobby.*Pass lobbyPath/);
    expect(resolveCoalitionReadRoots(cfg(), crf, lobby).lobby.root).toBe(lobby);
    const named = join(dir, "COALITION-Lobby");
    identity(named, LOBBY_GUID);
    expect(resolveCoalitionReadRoots(cfg(), crf).lobby.root).toBe(named);
  });

  it.each(["missing", "unreadable", "wrong", "nested"])("requires the CRF identity: %s", (kind) => {
    const crf = temp();
    makeCrf(crf);
    if (kind === "wrong") identity(crf, LOBBY_GUID);
    if (kind === "nested") put(join(crf, "addon.gproj"), `GameProject {\n Dependencies {\n  GUID "${CRF_GUID}"\n }\n}`);
    if (kind === "unreadable") put(join(crf, "addon.gproj"), "GameProject {");
    const found = { missing: "no addon.gproj", unreadable: "unreadable addon.gproj", wrong: LOBBY_GUID, nested: "no unique top-level GUID" }[kind];
    expect(() => resolveCoalitionReadRoots(cfg(), crf)).toThrow(`expected GUID ${CRF_GUID}, found ${found}`);
  });

  it.each(["wrong GUID", "no GUID", "no named sibling"])("does not use a sibling without Lobby identity: %s", (mode) => {
    const { dir, crf, lobby } = outside();
    identity(lobby, CRF_GUID);
    const named = join(dir, "COALITION-Lobby");
    if (mode === "wrong GUID") identity(named, CRF_GUID);
    if (mode === "no GUID") put(join(named, "addon.gproj"), "GameProject {\n}\n");
    const found = mode === "wrong GUID" ? CRF_GUID : "no unique top-level GUID";
    expect(() => resolveCoalitionReadRoots(cfg(), crf, undefined, "clone")).toThrow(
      mode === "no named sibling" ? "COALITION-Lobby not found" : `has ${found} (expected GUID ${LOBBY_GUID})`
    );
    const result = resolveCoalitionReadRoots(cfg(), crf);
    expect(result.lobby.label).toMatch(/^Workshop /);
    if (mode === "no named sibling") expect(result.rejectedLobby).toBeUndefined();
    else expect(result.rejectedLobby).toContain(found);
  });

  it("refuses an explicit external Lobby with the wrong GUID", () => {
    const { crf, lobby } = outside();
    identity(lobby, CRF_GUID);
    expect(() => resolveCoalitionReadRoots(cfg(), crf, lobby)).toThrow(`expected GUID ${LOBBY_GUID}, found ${CRF_GUID}`);
  });

  it.each(["crf", "lobby"])("refuses invalid and forbidden %s paths (including junctions)", (which) => {
    const { dir, crf, lobby } = outside();
    const run = (p: string, config = cfg()) => which === "crf" ? resolveCoalitionReadRoots(config, p, lobby) : resolveCoalitionReadRoots(config, crf, p);
    const valid = which === "crf" ? crf : lobby;
    expect(() => run(`${valid}${sep}..${sep}${which === "crf" ? "arbitrary-crf" : "arbitrary-lobby"}`)).toThrow("Path traversal");
    expect(() => run(join(valid, "NUL"))).toThrow("reserved device name");
    if (process.platform === "win32") for (const p of [String.raw`\\share\dir`, String.raw`\\?\C:\dir`]) expect(() => run(p)).toThrow("absolute local path");
    for (const key of ["gamePath", "workbenchPath", "workshopPath"]) {
      expect(() => run(valid, { ...cfg(), [key]: valid })).toThrow('source: "workshop"');
    }
    const wbAddons = join(dir, "wb", "addons");
    mkdirSync(dirname(wbAddons));
    symlinkSync(valid, wbAddons, "junction");
    const alias = join(dir, "cache-alias");
    symlinkSync(valid, alias, "junction");
    try {
      vi.stubEnv("ENFUSION_WORKBENCH_PROFILE", dirname(wbAddons));
      expect(() => run(wbAddons)).toThrow("Workbench addons link");
      expect(() => run(alias)).toThrow("Workbench addons link");
      vi.unstubAllEnvs();
      vi.stubEnv("ENFUSION_FORBIDDEN_DIRS", valid);
      expect(() => run(valid)).toThrow("forbidden");
      expect(() => run(alias)).toThrow("forbidden");
    } finally {
      vi.unstubAllEnvs();
      rmSync(alias);
      rmSync(wbAddons);
    }
  });

  it.each(["loose", "detached", "packed", "worktree", "none"])("labels data-only %s by reading files", (mode) => {
    const { dir, crf, lobby } = outside();
    const hash = "1234567890abcdef1234567890abcdef12345678";
    const ref = "refs/heads/task/x";
    const git = join(crf, ".git");
    if (mode === "worktree") {
      put(git, "gitdir: ../main/.git/worktrees/crf\n");
      put(join(dir, "main", ".git", "worktrees", "crf", "commondir"), "../..\n");
      put(join(dir, "main", ".git", "worktrees", "crf", "gitdir"), `${git}\n`);
      put(join(dir, "main", ".git", "worktrees", "crf", "HEAD"), `ref: ${ref}\n`);
      put(join(dir, "main", ".git", "packed-refs"), `${hash} ${ref}\n`);
    } else if (mode !== "none") {
      put(join(git, "HEAD"), mode === "detached" ? `${hash}\n` : `ref: ${ref}\n`);
      if (mode === "loose") put(join(git, ref), `${hash}\n`);
      if (mode === "packed") put(join(git, "packed-refs"), `${hash} ${ref}\n`);
    }
    const r = resolveCoalitionReadRoots(cfg(), crf, lobby);
    expect(r.crf.label).toBe(`data-only${mode === "none" ? ", not a git checkout" : mode === "detached" ? " 1234567" : " task/x 1234567"} (${crf})`);
  });

  it.each([".git link", "gitdir escape", "commondir escape", "loose ref escape", "packed ref link", "unreadable HEAD"])(
    "does not read escaped revision contents: %s", async (mode) => {
      const { dir, crf } = outside();
      const dot = join(crf, ".git"), external = join(dir, "external");
      const admin = join(dir, "main", ".git", "worktrees", "linked");
      const ref = "refs/heads/task/x", hash = "1234567890abcdef1234567890abcdef12345678";
      put(join(external, "HEAD"), `${hash}\n`);
      put(join(external, "task", "x"), `${hash}\n`);
      put(join(external, "packed-refs"), `${hash} ${ref}\n`);
      let unreadable: string | undefined;
      let linked: string | undefined;
      if (mode === ".git link") symlinkSync(external, dot, "junction");
      else if (mode === "gitdir escape") put(dot, `gitdir: ${external}\n`);
      else if (mode === "commondir escape") {
        put(dot, `gitdir: ${admin}\n`);
        put(join(admin, "gitdir"), `${dot}\n`);
        put(join(admin, "commondir"), `${external}\n`);
        put(join(admin, "HEAD"), `ref: ${ref}\n`);
      } else {
        put(join(dot, "HEAD"), `ref: ${ref}\n`);
        if (mode === "loose ref escape") {
          mkdirSync(join(dot, "refs"));
          symlinkSync(external, join(dot, "refs", "heads"), "junction");
          put(join(dot, "packed-refs"), `${hash} ${ref}\n`);
        }
        if (mode === "packed ref link") {
          linked = join(dot, "packed-refs");
          put(linked, `${hash} ${ref}\n`);
        }
        if (mode === "unreadable HEAD") unreadable = join(dot, "HEAD");
      }
      const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
      vi.mocked(readFileSync).mockClear();
      vi.mocked(lstatSync).mockImplementation(((path: string, options: never) => {
        if (path === unreadable) throw Object.assign(new Error("Denied"), { code: "EACCES" });
        if (path === linked) return { isSymbolicLink: () => true };
        return actual.lstatSync(path, options);
      }) as typeof lstatSync);
      try {
        expect(fileRevision(cfg(), crf)).toBe("revision unavailable");
        const paths = vi.mocked(readFileSync).mock.calls.map(([p]) => p);
        expect(paths.some((p) => String(p).startsWith(external))).toBe(false);
        if (mode === ".git link") expect(paths).toEqual([]);
        if (mode === "gitdir escape") expect(paths).toEqual([dot]);
        expect(paths).not.toContain(join(dot, ref));
        expect(paths).not.toContain(join(dot, "packed-refs"));
        expect(paths).not.toContain(join(admin, "HEAD"));
      } finally {
        vi.mocked(lstatSync).mockImplementation(actual.lstatSync);
      }
    }
  );
});

describe("resolveCoalitionRoots", () => {
  it("finds a CRF clone in the project path by its validator marker, and the sibling Lobby clone", () => {
    expect(where(resolveCoalitionRoots(cfg()))).toEqual(["loose", join(projects, "CrfClone"), "loose", join(projects, "COALITION-Lobby")]);
  });

  it("prefers the default mod folder when it holds the marker", () => {
    expect(resolveCoalitionRoots(cfg("CrfOther")).crf.root).toBe(join(projects, "CrfOther"));
    expect(resolveCoalitionRoots(cfg("AAA-NotCrf")).crf.root).toBe(join(projects, "CrfClone"));
  });

  it("then the guide's Projects folder, with the Lobby from the Workshop when no clone is beside CRF", () => {
    makeCrf(guideCrf);
    try {
      const r = resolveCoalitionRoots(cfg(undefined, empty));
      expect(where(r)).toEqual(["loose", guideCrf, "workshop", join(workshop, `COALITIONLobby_${LOBBY_GUID}`)]);
      expect(r.lobby.label).toBe(`Workshop 2.0.10 (${join(workshop, `COALITIONLobby_${LOBBY_GUID}`)})`);
      expect(resolveCoalitionRoots(cfg(), guideCrf).crf.root).toBe(guideCrf);
    } finally {
      rmSync(guideCrf, { recursive: true, force: true });
    }
  });

  it("reads CRF and Lobby from the Workshop when no clone exists anywhere", () => {
    const r = resolveCoalitionRoots(cfg(undefined, empty));
    expect(where(r)).toEqual(["workshop", join(workshop, `COALITIONFramework-CRF_${CRF_GUID}`), "workshop", join(workshop, `COALITIONLobby_${LOBBY_GUID}`)]);
    expect(r.crf.label).toMatch(/^Workshop 1\.8\.19 \(/);
  });

  it("source forces clones or Workshop copies", () => {
    expect(where(resolveCoalitionRoots(cfg(), undefined, undefined, "workshop")).filter((_, i) => i % 2 === 0)).toEqual(["workshop", "workshop"]);
    expect(() => resolveCoalitionRoots(cfg(undefined, empty), undefined, undefined, "clone")).toThrow(/^No CRF clone .*Coalition Mission Making Guide/);
    expect(() => resolveCoalitionRoots({ ...cfg(), workshopPath: empty }, undefined, undefined, "workshop")).toThrow(/^source "workshop": no CRF Workshop copy/);
  });

  it("refuses crfPath or lobbyPath with source workshop instead of ignoring them", () => {
    expect(() => resolveCoalitionRoots(cfg(), "CrfClone", undefined, "workshop")).toThrow(/^source "workshop" reads the Workshop copies, but crfPath names a clone/);
    expect(() => resolveCoalitionRoots(cfg(), undefined, "COALITION-Lobby", "workshop")).toThrow(/but lobbyPath names a clone/);
    expect(() => resolveCoalitionRoots(cfg(), "CrfClone", "COALITION-Lobby", "workshop")).toThrow(/but crfPath and lobbyPath name clones\. Drop them or source\.$/);
  });

  it.skipIf(process.platform !== "win32")("finds a CRF clone that the project path holds as a junction", () => {
    const linked = join(root, "linked-projects");
    mkdirSync(linked);
    execFileSync("cmd", ["/d", "/c", "mklink", "/J", join(linked, "Crf"), join(projects, "CrfClone")], { stdio: "ignore", windowsHide: true });
    try {
      expect(resolveCoalitionRoots(cfg(undefined, linked)).crf).toMatchObject({ kind: "loose", root: join(linked, "Crf") });
    } finally {
      execFileSync("cmd", ["/d", "/c", "rmdir", join(linked, "Crf")], { stdio: "ignore", windowsHide: true });
    }
  });

  it("names a clone with its git revision", () => {
    expect(resolveCoalitionRoots(cfg()).crf.label).toBe(`clone unknown (${join(projects, "CrfClone")})`);
  });

  it("rejects a crfPath or lobbyPath outside the project path and the guide's Projects folder", () => {
    expect(() => resolveCoalitionRoots(cfg(), join(root, "outside"))).toThrow("crfPath must be inside");
    expect(() => resolveCoalitionRoots(cfg(), undefined, join(root, "outside"))).toThrow("lobbyPath must be inside");
  });

  it("reports a missing CRF and a missing Lobby", () => {
    expect(() => resolveCoalitionRoots(cfg(), "AAA-NotCrf")).toThrow("No CRF clone");
    expect(() => resolveCoalitionRoots({ projectPath: join(root, "none") } as Config)).toThrow(/^No CRF clone .*, and no CRF Workshop copy/);
    expect(() => resolveCoalitionRoots(cfg(), undefined, "Missing-Lobby")).toThrow("COALITION-Lobby not found");
  });
});
