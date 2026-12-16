import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import type { Chosen } from "../../src/workbench/own-log.js";
import type { Config } from "../../src/config.js";
import { createHash } from "node:crypto";

const replies: Record<string, { code: number; stdout: string }> = {};
vi.mock("node:child_process", async (orig) => {
  const actual = await orig<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: vi.fn((_cmd: string, args: string[], _o: unknown, cb: (e: unknown, out: string, err: string) => void) => {
      const r = replies[basename(args.find((a) => a.endsWith(".py"))!)];
      cb(r.code ? Object.assign(new Error("exit"), { code: r.code }) : null, r.stdout, "");
    }),
  };
});
vi.mock("../../src/utils/python.js", () => ({ findPython: vi.fn(() => ({ cmd: "python", args: [], version: "3.14.2" })) }));
vi.mock("../../src/tools/mission-validate.js", { spy: true });
vi.mock("../../src/tools/script-check.js", { spy: true });

const { execFileSync, spawnSync } = await import("node:child_process");
const { findPython } = await import("../../src/utils/python.js");
const { formatPreflight, missionPreflight } = await import("../../src/tools/mission-preflight.js");
const { registerMissionPreflight } = await import("../../src/tools/mission-preflight.js");
const { registerMissionValidate } = await import("../../src/tools/mission-validate.js");
const { registerScriptCheck } = await import("../../src/tools/script-check.js");
const { laneTools } = await import("../../src/http/allowlist.js");
const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { missionNames } = await import("../../src/tools/mission-names.js");
const { makeProjects, write } = await import("../coalition/fixture.js");
const { buildTestPak } = await import("../pak/test-pak.js");
const { CRF_GUID, LOBBY_GUID } = await import("../../src/utils/coalition-paths.js");
const { ownWorkbenchLog } = await import("../../src/workbench/own-log.js");
const { pidInstanceFile } = await import("../../src/utils/instances.js");
const { STOCK_WORKBENCH_EXE } = await import("../../src/utils/workbench-image.js");
const { formatDialogs } = await import("../../src/watchdog/signals.js");
const { harness, FOLDER, PID, OWNER_CREATED, START1, TOOK, CANT, apiError } = await import("./reload-harness.js");

const hasGit = spawnSync("git", ["--version"]).status === 0;
const git = (dir: string, ...a: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { stdio: "ignore" });
const fixture = (name: string) => readFileSync(join(import.meta.dirname, "../fixtures/mission", name), "utf-8");

describe.skipIf(!hasGit)("mission_preflight", { timeout: 120_000 }, () => {
  let fx: ReturnType<typeof makeProjects>;
  beforeAll(() => {
    fx = makeProjects();
    const global = join(fx.root, "empty-git-config");
    writeFileSync(global, "");
    for (const [key, value] of Object.entries({ HOME: fx.root, XDG_CONFIG_HOME: fx.root, GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_COUNT: undefined, GIT_CONFIG_PARAMETERS: undefined })) vi.stubEnv(key, value);
    const profile = mkdtempSync(join(tmpdir(), "preflight-profile-"));
    write(profile, "logs/logs_2026-11-02_10-00-00/error.log", "10:00:02.000 SCRIPT    (E): Faction '12' is not a valid SCR_Faction\n");
    process.env.ENFUSION_WORKBENCH_PROFILE = profile;
    const origin = join(fx.root, "origin.git");
    execFileSync("git", ["init", "-q", "--bare", origin]);
    git(fx.crf, "init", "-q", "-b", "release");
    git(fx.crf, "add", ".");
    git(fx.crf, "commit", "-q", "-m", "release");
    git(fx.crf, "remote", "add", "origin", origin);
    git(fx.crf, "push", "-q", "origin", "release");
    git(fx.crf, "fetch", "-q", "origin");
    git(fx.crf, "checkout", "-q", "-b", "mission/fixture");
    write(fx.crf, "Worlds/Test/Author_TVT_Fixture.ent", 'SubScene {\n Parent "{9000000000000001}Worlds/Test/Test.ent"\n}\n\n');
    Object.assign(replies, {
      "validate_mission.py": { code: 1, stdout: fixture("qa_fail.txt") },
      "mission_synopsis.py": { code: 0, stdout: fixture("synopsis.txt") },
      "validate_resources.py": { code: 0, stdout: "All checks passed.\n" },
    });
  }, 120_000);
  afterAll(() => {
    delete process.env.ENFUSION_WORKBENCH_PROFILE;
    vi.unstubAllEnvs();
  });

  it("marks automatic rows from the tools, leaves the in-game rows open, and says no-go", async () => {
    const folder = join(process.env.ENFUSION_WORKBENCH_PROFILE!, "logs/logs_2026-11-02_10-00-00");
    const resolve = async () => [{ folder, why: "start-time match", bestEffort: true as const, pid: 2, created: 1, valid: () => true }];
    write(process.env.ENFUSION_WORKBENCH_PROFILE!, "logs/logs_2026-11-03_10-00-00/console.log", "foreign clean\n");
    const opts = { world: "Worlds/Test/Author_TVT_Fixture.ent", run: "wb-2-1" };
    const r = await missionPreflight(fx.config, opts, resolve);
    expect(r.rows.find(x => x.item === "Logs: no script errors")?.detail).toContain("cannot be ruled out; lines may also be missing");
    writeFileSync(join(folder, "error.log"), "clean\n");
    expect((await missionPreflight(fx.config, opts, resolve)).rows.find(x => x.item === "Logs: no script errors")).toMatchObject({
      status: "not run",
      detail: expect.stringContaining("shared log root: a clean log is not proof that no errors occurred; give the lane a logs folder for a proven log"),
    });
    const proven = async () => [{ folder, why: "launch record", pid: 2, created: 1, valid: () => true }];
    expect((await missionPreflight(fx.config, opts, proven)).rows.find(x => x.item === "Logs: no script errors")).toMatchObject({
      status: "pass",
      detail: expect.stringContaining("0 script errors and 0 VM exceptions"),
    });
    const status = Object.fromEntries(r.rows.map((x) => [x.item, x.status]));
    expect(r.verdict).toBe("no-go");
    expect(status).toMatchObject({
      "Branch is mission/<name> (CI runs Mission QA only there)": "pass",
      "Up to date with release": "pass",
      "World, layers, .conf and added files committed": "fail",
      "No MCP handler files in the change": "pass",
      "Mission QA (validate_mission.py, as CI)": "fail",
      "Resource integrity (validate_resources.py, as CI)": "pass",
      "Automatic boxes: mission file, .conf, play area and markers, briefings": "pass",
      "Logs: no script errors": "fail",
      "Slot in as each side: slotting menu, factions and ratios": "in game",
      "Read every side's briefing in game": "in game",
      "Spawn in: each side's gearscript and safe start zone": "in game",
      "Play every objective through to a win for each side": "in game",
      "Check map markers and the play area border for each side": "in game",
      "Join in progress with Start only clients": "in game",
      "Gearscripts tested in game": "in game",
      "Faction(s), Objectives and the briefing screenshot filled in": "you",
    });
    const row = (item: string) => r.rows.find((x) => x.item.startsWith(item))!;
    expect(row("Mission QA").detail).toBe("3 failures, 0 warnings");
    expect(row("Automatic boxes").detail).toBe("5/5 ticked");
    expect(row("Spawn in").detail).toBe("files: BLUFOR has no safestart zone; INDFOR has no safestart zone");
    const names = missionNames(fx.config, { action: "check", world: "Worlds/Test/Author_TVT_Fixture.ent" }).split("\n").filter((l) => l.startsWith("WARNING "));
    expect(row("Names follow plugin 6").status).toBe(names.length ? "fail" : "pass");
    expect(row("mission_inspect rules").status).toBe("warn");
    expect(row("mission_inspect rules").detail).toContain("Vanilla composition on the guide's avoid list");
    const text = formatPreflight(r);
    expect(text).toMatch(/^# Preflight Worlds\/Test\/Author_TVT_Fixture\.ent: NO-GO/);
    expect(text.indexOf("## Before you submit")).toBeLessThan(text.indexOf("## Submitting"));
    expect(text).toContain("- [in game] Join in progress with Start only clients");
  });

  it("picks the changed world itself, and marks the CRF checks not run without Python", async () => {
    vi.mocked(findPython).mockReturnValueOnce(null);
    const resolve = vi.fn(async () => [{ undecided: "a Workbench of this lane is starting", pending: "starting" as const, candidates: [] }]);
    const r = await missionPreflight(fx.config, {}, resolve);
    expect(r.rows.find(x => x.item === "Logs: no script errors")).toMatchObject({ status: "not run", detail: expect.stringContaining("name the run to read: run: <id>; this session's runs: none") });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(r.world).toBe("Worlds/Test/Author_TVT_Fixture.ent");
    const qa = r.rows.find((x) => x.item.startsWith("Mission QA"))!;
    expect(qa).toMatchObject({ status: "not run" });
    expect(qa.detail).toMatch(/Python 3 not found/);
    expect(r.verdict).toBe("no-go");
  });

  it("returns the same failing checks and no-go with no lane and on W2", async () => {
    const results = [];
    for (const lane of [undefined, "W2"] as const) {
      const config = { ...fx.config, lane };
      const server = new McpServer({ name: "test", version: "1" });
      const client = new Client({ name: "test", version: "1" });
      const routed = laneTools(server, config);
      registerMissionValidate(routed, config);
      registerMissionPreflight(routed, config);
      const [a, b] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(a), client.connect(b)]);
      try {
        const world = "Worlds/Test/Author_TVT_Fixture.ent";
        const validate = await client.callTool({ name: "mission_validate", arguments: { world } });
        const summary = (validate.content as [{ text: string }])[0].text.split("\n")[0];
        const preflight = await client.callTool({ name: "mission_preflight", arguments: { world, format: "json" } });
        const calls = vi.mocked(findPython).mock.calls.length;
        for (const run of ["latest", "wb-1", "../x"]) {
          const bad = await client.callTool({ name: "mission_preflight", arguments: { world, run } });
          expect(bad.isError).toBe(true);
          expect((bad.content as [{ text: string }])[0].text).toContain('"validation": "regex"');
        }
        expect(vi.mocked(findPython)).toHaveBeenCalledTimes(calls);
        const { rows, verdict } = JSON.parse((preflight.content as [{ text: string }])[0].text) as Awaited<ReturnType<typeof missionPreflight>>;
        expect(summary).toMatch(/\*\*  FAIL \(3 failures, 0 warnings\)$/);
        expect(verdict).toBe("no-go");
        expect(rows.find((r) => r.item.startsWith("Mission QA"))?.status).toBe("fail");
        results.push({ summary, rows, verdict });
      } finally {
        await server.close();
      }
    }
    expect(results[0]).toEqual(results[1]);
  });

  it("does not pass checks with missing output even if the processes exit zero", async () => {
    const saved = { ...replies };
    try {
      for (const name of Object.keys(replies)) replies[name] = { code: 0, stdout: "" };
      const r = await missionPreflight(fx.config, { world: "Worlds/Test/Author_TVT_Fixture.ent" });
      expect(r.verdict).toBe("no-go");
      for (const name of ["Mission QA", "Resource integrity", "Automatic boxes"]) {
        expect(r.rows.find((x) => x.item.startsWith(name))).toMatchObject({ status: "not run" });
      }
    } finally {
      Object.assign(replies, saved);
    }
  });

  it("an option-like base stops mission_git, which shows as not run, and nothing runs with it", async () => {
    const r = await missionPreflight(fx.config, { world: "Worlds/Test/Author_TVT_Fixture.ent", base: "--output=x" });
    expect(r.rows.find((x) => x.item.startsWith("mission_git"))).toMatchObject({ status: "not run", detail: expect.stringContaining("--output=x is not a commit") });
  });

  const rowsOf = (r: Awaited<ReturnType<typeof missionPreflight>>, item: string) => r.rows.find(x => x.item.startsWith(item));
  const run = `wb-${PID}-${OWNER_CREATED}`;
  const logItem = "Logs: no script errors", script = "Scripts compile";
  const faction = (id: string) => `10:00:02.000 SCRIPT    (E): 'SCR_Faction' is trying to set friendly factions on init but '${id}' is not a valid SCR_Faction!`;
  function ready(crf: string) {
    const h = harness();
    const gproj = join(crf, "addon.gproj");
    const owner = { owned: true, pid: PID, created: OWNER_CREATED, gproj };
    h.client.portOwnerInfo = vi.fn(async () => owner);
    const choice: Chosen = { ...owner, why: "launch record", folder: join(h.root, FOLDER), valid: vi.fn(() => true) };
    const own = vi.fn(async () => [choice]);
    return { h, choice, own, owner };
  }

  it("P1 keeps the default task-at-parity output byte-equal, then refuses integration or release lag", async () => {
    const m = makeProjects();
    write(m.crf, "addon.gproj", `GameProject {\n GUID "${CRF_GUID}"\n}\n`);
    write(m.crf, "Missions/Test/Author_1031_TVT4_Fixture.conf", `SCR_MissionHeader {
 World "{8000000000000001}${m.worldRel}"
 m_sName "COA TVT4 Fixture"
 m_sAuthor "Author"
 m_sGameMode "TVT"
 m_sTerrainName "Test"
}\n`);
    write(m.lobby, "Scripts/Game/Modes.c", "enum COA_EGamemode {\n TVT\n}\n");
    rmSync(join(m.crf, "Worlds/Test/Author_TVT_Fixture_Layers/PROPS.layer"));
    git(m.crf, "init", "-qb", "release");
    git(m.crf, "add", ".");
    git(m.crf, "commit", "-qm", "release");
    git(m.crf, "update-ref", "refs/remotes/origin/release", "HEAD");
    git(m.crf, "checkout", "-qb", "mission/fixture");
    writeFileSync(m.world, `${readFileSync(m.world, "utf8")}\n`);
    git(m.crf, "commit", "-qam", "mission");
    const saved = replies["validate_mission.py"];
    replies["validate_mission.py"] = { code: 0, stdout: "0 failure(s), 0 warning(s) across 1 world(s).\n" };
    try {
      const collect = async () => {
        const { h, choice, own } = ready(m.crf);
        write(choice.folder, "error.log", `${faction("11")}\n${faction("12")}\n`);
        const ownerInfo = h.client.portOwnerInfo;
        h.client.portOwnerInfo = async () => {
          write(choice.folder, "error.log", "10:00:03.000 SCRIPT (E): after the log read\n");
          return ownerInfo();
        };
        const r = await missionPreflight(m.config, { world: m.worldRel, run }, own, h.finishes().client);
        return { r, sent: h.sent, logFolder: choice.folder };
      };
      git(m.crf, "checkout", "-qb", "task/1-x");
      const { r, sent, logFolder } = await collect();
      const digest = (text: string) => createHash("sha256").update(text).digest("hex");
      const shortSha = execFileSync("git", ["-C", m.crf, "rev-parse", "--short", "HEAD"], { encoding: "utf-8" }).trim();
      const stable = (text: string, escaped = false) => [
        [m.crf, "<fixture CRF>"], [m.lobby, "<fixture Lobby>"], [logFolder, "<fixture log>"],
        [shortSha, "<fixture SHA>"], [run, "wb-fixture"],
      ].reduce((out, [value, marker]) => out.replaceAll(escaped ? JSON.stringify(value).slice(1, -1) : value, marker), text);
      expect([digest(stable(formatPreflight(r))), digest(stable(JSON.stringify(r, null, 1), true))], stable(formatPreflight(r))).toEqual([
        "f1d4a17d14cda687bb1599b1c8ff8915cb8dbc7a1393aec21c5870d6aa67ab18",
        "f515be2de7c2112776bd5b74dcdb17770ef939caaf0b379c59098fc6b6262bf9",
      ]);
      expect(r.verdict, formatPreflight(r)).toBe("go");
      expect(r.rows.filter(x => x.status !== "in game" && x.status !== "you").every(x => x.status === "pass")).toBe(true);
      expect(rowsOf(r, "Branch: task task/1-x into integration mission/fixture")).toMatchObject({ status: "pass" });
      expect(rowsOf(r, "Up to date with integration branch")).toMatchObject({ status: "pass", detail: "0 behind, 0 ahead of mission/fixture, as of the last fetch" });
      expect(missionNames(m.config, { action: "check", world: m.worldRel })).toContain("WARNING CRF is on branch task/1-x");
      expect(rowsOf(r, "Names follow plugin 6")).toMatchObject({ status: "pass" });
      expect(rowsOf(r, logItem)).toMatchObject({ status: "pass", detail: expect.stringMatching(/KN-1 x1.*KN-2 x1/) });
      expect(sent).toEqual(["EMCP_WB_GetState", "marker", "ReloadScripts"]);
      git(m.crf, "checkout", "-q", "mission/fixture");
      const current = (await collect()).r;
      expect(current.verdict).toBe("go");
      expect(rowsOf(current, "Branch is mission/")?.detail).toBe("mission/fixture; this is the integration branch");
      expect(rowsOf(current, "Up to date with integration branch")).toBeUndefined();
      for (const msg of ["one", "two"]) git(m.crf, "commit", "--allow-empty", "-qm", msg);
      git(m.crf, "checkout", "-q", "task/1-x");
      const behind = (await collect()).r;
      expect(behind.verdict).toBe("no-go");
      expect(rowsOf(behind, "Up to date with integration branch")).toMatchObject({ status: "fail", detail: "2 behind, 0 ahead of mission/fixture, as of the last fetch" });
      expect(rowsOf(behind, "Up to date with release")).toEqual(rowsOf(r, "Up to date with release"));
      git(m.crf, "checkout", "-q", "release");
      git(m.crf, "commit", "--allow-empty", "-qm", "release advances");
      git(m.crf, "update-ref", "refs/remotes/origin/release", "HEAD");
      git(m.crf, "checkout", "-q", "task/1-x");
      expect(rowsOf((await collect()).r, "Up to date with release")).toMatchObject({ status: "fail", detail: expect.stringContaining("1 behind origin/release") });
    } finally { replies["validate_mission.py"] = saved; }
  });

  it("lists run IDs without pinning any log and refuses an absent ID exactly", async () => {
    const { h, choice, own } = ready(fx.crf);
    const r = await missionPreflight(fx.config, {}, own, h.client);
    expect(own).toHaveBeenCalledWith(20);
    for (const item of [logItem, script]) expect(rowsOf(r, item)).toMatchObject({
      status: "not run", detail: `name the run to read: run: <id>; this session's runs: ${run} (${choice.folder}, live)`,
    });
    const refused = await missionPreflight({ ...fx.config, lane: "W2" }, { run: "wb-99-1" }, own, h.client);
    expect(rowsOf(refused, logItem)).toMatchObject({ status: "not run",
      detail: `Logs: run wb-99-1 is not a Workbench run of this session (lane W2, port ${h.client.port}). This session's runs: ${run}.`,
    });
    expect(choice.valid).not.toHaveBeenCalled();
    expect(h.client.portOwnerInfo).not.toHaveBeenCalled();
    expect(h.sent).toEqual([]);
    const newer = { ...choice, created: choice.created + 1, valid: vi.fn(() => true) };
    const unrecorded = { ...newer, why: "no launch record; matched this listener's start time, start-time match" };
    own.mockResolvedValue([unrecorded, newer, choice]);
    write(choice.folder, "error.log", "clean\n");
    const selected = await missionPreflight(fx.config, { run }, own);
    expect(rowsOf(selected, logItem)?.status).toBe("pass");
    expect(newer.valid).not.toHaveBeenCalled();
    expect(choice.valid).toHaveBeenCalled();
  });

  it.each(["owner", "lane", "port", "profile"])("refuses a real launch record with foreign %s", async (foreign) => {
    const { h } = ready(fx.crf);
    const config = { ...fx.config, lane: "W2", workbenchHost: "127.0.0.1", workbenchPort: 5775 } as Config;
    const created = OWNER_CREATED;
    const own = { pid: 321, created: created - 20_000 };
    const other = { pid: 322, created: created - 10_000 };
    const proc = async (pid: number) => {
      const p = [own, other, { pid: PID, created }].find(x => x.pid === pid);
      return p && { ...p, ppid: 1, exe: STOCK_WORKBENCH_EXE, cmd: "x" };
    };
    h.client.ownership = () => ({ platform: "win32", root: h.root, owner: own, proc,
      seen: new Map([[other.pid, { ...other, ppid: 1, exe: STOCK_WORKBENCH_EXE, cmd: "x" }]]),
      listeners: async () => JSON.stringify([{ LocalPort: 5775, OwningProcess: PID }]) });
    const record = { kind: "workbench", pid: PID, created, startedAt: created, exe: STOCK_WORKBENCH_EXE,
      ownerPid: foreign === "owner" ? other.pid : own.pid, ownerCreated: foreign === "owner" ? other.created : own.created,
      ownerStartedAt: foreign === "owner" ? other.created : own.created, port: foreign === "port" ? 5776 : 5775,
      lane: foreign === "lane" ? "W3" : "W2", profile: foreign === "profile" ? "other" : undefined };
    writeFileSync(pidInstanceFile(h.root, PID), JSON.stringify(record));
    const resolve = (n?: number) => ownWorkbenchLog(h.client, config, n);
    const reasons: Record<string, string> = {
      owner: "started by another MCP that is still running",
      lane: "the launch record is lane W3's, not this one's",
      port: "the launch record is not for port 5775",
      profile: 'started by profile "other"',
    };
    expect(await resolve(20)).toMatchObject([{ undecided: expect.stringContaining(reasons[foreign]) }]);
    const r = await missionPreflight(config, { run }, resolve, h.client);
    expect(rowsOf(r, logItem)).toMatchObject({ status: "not run", detail: `Logs: run ${run} is not a Workbench run of this session (lane W2, port 5775). This session's runs: none.` });
    expect(r.verdict).toBe("no-go");
    expect(h.sent).toEqual([]);
  });

  it.each(["finished", "foreign PID", "foreign creation", "outside", "no client", "profile", "replacement", "reused PID"])("does not send even a mode probe for %s", async (why) => {
    const { h, choice, own, owner } = ready(fx.crf);
    write(choice.folder, "error.log", "clean\n");
    if (why === "finished") choice.why = "finished run (launch record)";
    if (why === "outside") choice.gproj = join(fx.lobby, "addon.gproj");
    const replacement = { ...owner, pid: owner.pid + 1 };
    const reused = { ...owner, created: owner.created + 1 };
    const info = vi.mocked(h.client.portOwnerInfo);
    if (why === "foreign PID") info.mockResolvedValueOnce(replacement);
    if (why === "foreign creation") info.mockResolvedValueOnce(reused);
    if (why === "replacement" || why === "reused PID") info.mockResolvedValueOnce(owner).mockResolvedValueOnce(why === "replacement" ? replacement : reused);
    const r = await missionPreflight({ ...fx.config, profile: why === "profile" ? "p" : undefined }, { run }, own, why === "no client" ? undefined : h.client);
    expect(rowsOf(r, logItem)?.status).toBe("pass");
    expect(rowsOf(r, script)).toMatchObject({ status: "not run", detail: expect.stringContaining(
      why === "finished" ? "has ended; script_check needs the running Workbench" : why === "outside" ? "not this CRF checkout" :
      why === "no client" ? "no Workbench client" : why === "profile" ? "not available under a profile" : `the Workbench on this port is not run ${run}`,
    ) });
    expect(info).toHaveBeenCalledTimes(why.startsWith("foreign") ? 1 : why === "replacement" || why === "reused PID" ? 2 : 0);
    expect(h.sent).toEqual([]);
  });

  it("keeps the dialog that blocked the reload marker, when ValidateScripts is not there", async () => {
    const { h, own } = ready(fx.crf);
    const box = formatDialogs([{ pid: PID, dialogs: [{ hwnd: 1, cls: "#32770", text: "Virtual machine exception", buttons: ["Abort", "Retry", "Ignore"] } as never] }]);
    const normal = h.client.rawCall;
    h.client.rawCall = (async (f: string, p: never, o: never) => {
      if (f === "ValidateScripts") throw apiError('Workbench error: Undefined API func "ValidateScripts"');
      if (f === "EMCP_WB_GetState") return normal.call(h.client, f, p, o);
      throw Object.assign(apiError(`Workbench call "${f}" was not answered: a dialog blocks Workbench.\n${box}`), { code: "TIMEOUT" });
    }) as never;
    const row = rowsOf(await missionPreflight(fx.config, { run }, own, h.client), script);
    expect(row).toMatchObject({ status: "not run", detail: expect.stringContaining("buttons: Abort, Retry, Ignore") });
  });

  it("P14 and D13 fail on real compile errors, print the first three, and map play refusal", async () => {
    const { h, own } = ready(fx.crf);
    const issues = [1, 2, 3, 4].map(n => `14:45:02.110 SCRIPT (E): @"Scripts/Game/Bad.c,${n}": unexpected token '?'`);
    h.at(1000, () => { h.append([START1, ...issues, CANT, TOOK]); h.fail(apiError("Workbench error: Compilation failed")); });
    const broken = await missionPreflight(fx.config, { run }, own, h.client);
    expect(rowsOf(broken, script)).toMatchObject({ status: "fail", detail: expect.stringMatching(/Errors: 4, warnings: 0\.[\s\S]*Bad\.c:3.*unexpected token '\?'/) });
    expect(formatPreflight(broken)).toMatch(/\[FAIL\] Scripts compile[\s\S]*Bad\.c:3.*unexpected token '\?'/);
    expect(rowsOf(broken, script)?.detail).not.toContain("Bad.c:4");
    expect(broken.verdict).toBe("no-go");
    for (const [errors, status] of [[[], "pass"], [[{ error: "bad", file: "Scripts/Game/Bad.c", line: 1 }], "fail"]] as const) {
      const v = ready(fx.crf);
      mkdirSync(join(fx.crf, "Scripts/Game"), { recursive: true });
      writeFileSync(join(fx.crf, "Scripts/Game/Bad.c"), "");
      vi.mocked(v.h.client.rawCall).mockImplementation((async (_f: string, p: { Configuration?: string }) => {
        if (p.Configuration === "HEADLESS") throw apiError("Workbench error: unknown configuration");
        return { Errors: errors, Warnings: [] };
      }) as never);
      const row = rowsOf(await missionPreflight(fx.config, { run }, v.own, v.h.client), script);
      expect(row?.status).toBe(status);
      if (status === "pass") expect(row?.detail).toContain("Server scripts were not checked");
      const blocked = ready(fx.crf);
      vi.mocked(blocked.h.client.rawCall).mockImplementation((async (_f: string, p: { Configuration?: string }) => {
        if (p.Configuration !== "HEADLESS") return { Errors: errors, Warnings: [] };
        throw Object.assign(apiError('Workbench call "ValidateScripts" was not answered: a dialog blocks Workbench.\n' + formatDialogs([{ pid: PID, dialogs: [{ hwnd: 1, cls: "#32770", text: "Virtual machine exception", children: [{ hwnd: 2, cls: "Static", text: "NULL pointer\n----------------\nClass: T\nFunction: Run\nStack trace:\nT.c:8" }], buttons: ["Abort", "Retry", "Ignore"] } as never] }])), { code: "TIMEOUT" });
      }) as never);
      const held = rowsOf(await missionPreflight(fx.config, { run }, blocked.own, blocked.h.client), script);
      expect(held?.status).toBe(status === "pass" ? "not run" : "fail");
      expect(held?.detail).toContain("buttons: Abort, Retry, Ignore");
      rmSync(join(fx.crf, "Scripts/Game/Bad.c"));
    }
    const play = ready(fx.crf);
    play.h.state.mode = "play";
    const refused = await missionPreflight(fx.config, { run }, play.own, play.h.client);
    expect(rowsOf(refused, script)).toMatchObject({ status: "not run", detail: expect.stringContaining("Workbench is in play mode") });
    expect(play.h.sent).toEqual(["EMCP_WB_GetState"]);
  });

  function validateReply(boxes: string, isError: boolean) {
    vi.mocked(registerMissionValidate).mockImplementationOnce(server => {
      server.registerTool("fixture", { inputSchema: {} }, async () => ({
        isError,
        content: [{ type: "text", text: `**Mission check: Fixture**  PASS (0 failures, 0 warnings, 0 resource problems)\nPR automated checks: ${boxes} ticked` }],
      }));
    });
  }

  it("P14 ignores pass-like validate text when the tool says isError", async () => {
    validateReply("5/5", true);
    const r = await missionPreflight(fx.config);
    for (const item of ["Mission QA", "Resource integrity", "Automatic boxes"]) {
      expect(rowsOf(r, item)).toMatchObject({ status: "not run", detail: "mission_validate returned an error" });
    }
  });

  it("P14 zero automatic boxes are not run, even at 0/0", async () => {
    validateReply("0/0", false);
    expect(rowsOf(await missionPreflight(fx.config), "Automatic boxes")).toMatchObject({ status: "not run", detail: "no automatic boxes reported" });
  });

  it.each([
    ["compiled", "script_check returned an error"],
    ["compile failed", "Errors: 1, warnings: 0."],
  ])("P14 and D13 leave isError without compile-error lines not run: %s", async (heading, detail) => {
    const { h, choice, own } = ready(fx.crf);
    write(choice.folder, "error.log", "clean\n");
    vi.mocked(registerScriptCheck).mockImplementationOnce(server => {
      server.registerTool("fixture", { inputSchema: {} }, async () => ({
        isError: true, content: [{ type: "text", text: `${heading}\nReload of Workbench PID ${PID} on port 5775.\nErrors: 1, warnings: 0.` }],
      }));
    });
    const r = await missionPreflight(fx.config, { run }, own, h.client);
    expect(rowsOf(r, script)).toMatchObject({ status: "not run", detail });
    expect(r.verdict).toBe("no-go");
  });

  it("reads the Lobby through its Workshop copy when no clone is beside CRF", async () => {
    const files = readdirSync(fx.lobby, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => relative(fx.lobby, join(e.parentPath, e.name)).replace(/\\/g, "/"));
    const ws = join(fx.root, "workshop", `COALITIONLobby_${LOBBY_GUID}`);
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, "ServerData.json"), '{"name":"x","revision":{"version":"2.0.10"}}');
    writeFileSync(join(ws, "data.pak"), buildTestPak(files.map((p) => ({ path: p, content: readFileSync(join(fx.lobby, p), "utf-8"), compress: false }))));
    rmSync(fx.lobby, { recursive: true });
    const r = await missionPreflight({ ...fx.config, workshopPath: join(fx.root, "workshop") }, { world: "Worlds/Test/Author_TVT_Fixture.ent" });
    const row = (item: string) => r.rows.find((x) => x.item.startsWith(item))!;
    expect(row("Names follow plugin 6").status).not.toBe("not run");
    expect(row("mission_inspect rules")).toMatchObject({ status: "warn" });
    expect(row("Spawn in").detail).toBe("files: BLUFOR has no safestart zone; INDFOR has no safestart zone");
  });
});
