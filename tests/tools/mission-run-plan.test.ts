import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildPlan, checkArgs, checkGrants, parseLockStatus, pickPort, type MissionRunArgs, type PortProbes, type Resolved } from "../../src/tools/mission-run-plan.js";

const session = "ses_db3f405c5ffe20HhlfSnf2Wk82";
const sample = String.raw`HELD
freeze: not frozen, lifted at line 5: FREEZE LIFTED (lock script, 2026-11-28 21:11:25 -05:00, run by ${"\u0044on"}, asked by none, ${"\u0044on"} verbatim: "unfreeze the four-lane lock").
W1 free (NET API port 5775)
W2 free (NET API port 5776)
W3 free (NET API port 5777)
W4 free (NET API port 5778)
C1 held, id 1354: C1 mask 0x000C held by MissionGateRunner (${session}) until 2026-12-06 11:57:53 -05:00
C2 held, id 1356: C2 mask 0x0030 held by MissionGateRunner (${session}) until 2026-12-06 11:23:40 -05:00
C3 free (mask 0x00C0)
C4 free (mask 0x0300)
C5 free (mask 0x0C00)
C6 free (mask 0x3000)
C7 free (mask 0xC000)
process ArmaReforgerServerDiag 42328 (server), start 2026-12-06 10:52:56 -05:00, affinity 0x000C, path C:\Program Files (x86)\Steam\steamapps\common\Arma Reforger Server\ArmaReforgerServerDiag.exe: held by id 1354
process ArmaReforgerSteamDiag 6088 (client), start 2026-12-06 10:53:43 -05:00, affinity 0x0030, path C:\Program Files (x86)\Steam\steamapps\common\Arma Reforger\ArmaReforgerSteamDiag.exe: held by id 1356
port 5775 (W1): free
port 5776 (W2): free
port 5777 (W3): free
port 5778 (W4): free
free RAM: 28.2 GB`;

const until = "2026-12-06 11:57:53 -05:00";
const deadline = Date.parse("2026-12-06T11:10:00-05:00");
const masks = [0x000C, 0x0030, 0x00C0, 0x0300, 0x0C00, 0x3000, 0xC000];
const hex = (n: number) => `0x${n.toString(16).toUpperCase().padStart(4, "0")}`;

function idleSample(sizes: number[]) {
  const rows = masks.map((mask, i) => `C${i + 1} free (mask ${hex(mask)})`);
  let first = 0;
  sizes.forEach((size, i) => {
    const names = Array.from({ length: size }, (_, j) => `C${first + j + 1}`);
    const mask = masks.slice(first, first + size).reduce((a, b) => a | b, 0);
    for (const name of names) rows[first++] = `${name} held, id ${1354 + i}: ${names.join("+")} mask ${hex(mask)} held by MissionGateRunner (${session}) until ${until}`;
  });
  return sample.replace(/^C1 .+\n(?:C[2-7] .+\n){6}/m, `${rows.join("\n")}\n`)
    .replace(/^process .+\nprocess .+$/m, "processes: none");
}

function parsed(text: string) {
  const result = parseLockStatus(text);
  if (typeof result === "string") throw new Error(result);
  return result;
}

const root = resolve("mission-run-fixture");
const config = { lane: "W2", serverPath: join(root, "Arma Reforger Server"), gamePath: join(root, "Arma Reforger") };
const args: MissionRunArgs = { lane: "W2", world: join(root, "test.ent"), clients: 2, grants: [1354, 1355] };
const resolved: Resolved = {
  gproj: join(root, "addon.gproj"), world: "Worlds/test.ent", addonsDirs: [root], addons: ["Fixture"], port: 2523,
  runDir: join(root, "mission-run", "20261206-110000-W2-2523-1234abcd"),
  grants: [
    { id: 1354, slot: "C1", mask: 0x000C },
    { id: 1354, slot: "C2", mask: 0x0030 },
    { id: 1355, slot: "C3", mask: 0x00C0 },
  ],
};

function checked(extra: Partial<MissionRunArgs> = {}) {
  const result = checkArgs({ ...args, ...extra }, config);
  if (typeof result === "string") throw new Error(result);
  return result;
}

describe("lock status and grant proof", () => {
  it("reads the verbatim status sample and refuses its full grants", () => {
    const status = parsed(`${sample.replaceAll("\n", "\r\n")}\r\n`);
    expect(status).toEqual({
      head: "HELD",
      grants: [
        { id: 1354, session, slots: ["C1"], mask: 0x000C, expired: false, until: Date.parse("2026-12-06T11:57:53-05:00") },
        { id: 1356, session, slots: ["C2"], mask: 0x0030, expired: false, until: Date.parse("2026-12-06T11:23:40-05:00") },
      ],
      processes: [
        { pid: 42328, affinity: 0x000C, start: Date.parse("2026-12-06T10:52:56-05:00"), heldBy: 1354 },
        { pid: 6088, affinity: 0x0030, start: Date.parse("2026-12-06T10:53:43-05:00"), heldBy: 1356 },
      ],
    });
    expect(checkGrants(status, session, [1354], 1, deadline)).toMatch(/1354.*in use/);
  });

  it("refuses a copied ID from another session", () => {
    expect(checkGrants(parsed(idleSample([1])), "other-session", [1354], 1, deadline)).toMatch(/1354.*another session/);
  });

  it("names the missing grant", () => {
    expect(checkGrants(parsed(idleSample([1])), session, [99999], 1, deadline)).toMatch(/99999.*no server slots/);
  });

  it("names the expired grant even if its timestamp would cover the deadline", () => {
    const status = parsed(idleSample([1]).replace(`until ${until}`, `until ${until} EXPIRED`));
    expect(checkGrants(status, session, [1354], 1, deadline)).toMatch(/1354.*EXPIRED/);
  });

  it.each(["11:57:53", "11:57:54"])("refuses an until at or before the deadline %s", (at) => {
    expect(checkGrants(parsed(idleSample([1])), session, [1354], 1, Date.parse(`2026-12-06T${at}-05:00`))).toMatch(/1354.*deadline/);
  });

  it.each([
    ["FROZEN header and freeze record", sample.replace(/^HELD\nfreeze: .+/, "FROZEN\nfreeze: FROZEN since line 5: FREEZE")],
    ["unparsed ledger line", sample.replace("\nW1", "\nunparsed line 3: bad record\nW1")],
    ["v1 missing freeze line", sample.replace(/^freeze: .+\n/m, "")],
    ["truncated before its footer", sample.slice(0, -5)],
    ["empty capture", ""],
    ["duplicate slot assigned to two grants", sample.replace("\nC2 held", `\nC1 held, id 1355: C1 mask 0x000C held by MissionGateRunner (${session}) until ${until}\nC2 held`)],
    ["two-slot mask mismatch", idleSample([2]).replace(/^(C2 held, .+)0x003C/m, (_, prefix) => `${prefix}0x0030`)],
    ["two-slot session mismatch", idleSample([2]).replace(/^(C2 held, .+)\(ses[^)]+\)/m, "$1(other-session)")],
    ["two-slot until mismatch", idleSample([2]).replace(/^(C2 held, .+)11:57:53/m, (_, prefix) => `${prefix}11:57:54`)],
    ["missing half of a two-slot label", idleSample([2]).replace(/^C2 held, .+$/m, "C2 free (mask 0x0030)")],
    ["dangling process grant", sample.replace(".exe: held by id 1354", ".exe: held by id 99999")],
    ["missing process section", sample.replace(/^process .+\nprocess .+\n/m, "")],
    ["scan warning", sample + "\nWARNING: the process check could not run"],
    ["invalid date", idleSample([1]).replace("2026-12-06 11:57:53", "2026-02-30 11:57:53")],
    ["unknown line", sample.replace("\nW1", "\nunknown line\nW1")],
  ])("refuses edited fixture: %s", (_label, text) => {
    expect(parseLockStatus(text)).toMatch(/unreadable|contradictory|FROZEN/);
  });

  it("parses an edited UNACCOUNTED header, process and held Workbench lane", () => {
    const text = sample.replace("HELD", "UNACCOUNTED: OtherWorkbench 6000")
      .replace(/^W2 free .+$/m, `W2 held, id 1357: W2 held by MissionGateRunner (${session}) until ${until}`)
      .replace("port 5776 (W2): free", "port 5776 (W2): PID 6001")
      .replace("\nport 5775", String.raw`
process OtherWorkbench 6000 (unverified), start unreadable, affinity unreadable, path unreadable: UNACCOUNTED
process ArmaReforgerWorkbenchSteamDiag 6001 (workbench, lane W2), start 2026-12-06 10:53:43 -05:00, affinity 0x0003, path C:\Tools\Workbench.exe: held by id 1357
port 5775`);
    const status = parsed(text);
    expect(status.head).toBe("UNACCOUNTED");
    expect(status.grants.map((g) => g.id)).toEqual([1354, 1356]);
    expect(status.processes.slice(-2)).toEqual([
      { pid: 6000, affinity: null, start: null, heldBy: undefined },
      { pid: 6001, affinity: 3, start: Date.parse("2026-12-06T10:53:43-05:00"), heldBy: 1357 },
    ]);
  });

  it("refuses reuse of a two-slot grant when only one slot is occupied", () => {
    const text = idleSample([2]).replace("processes: none", sample.split("\n").find((l) => l.startsWith("process ArmaReforgerServerDiag"))!);
    expect(checkGrants(parsed(text), session, [1354], 1, deadline)).toMatch(/1354.*in use/);
  });

  const table = Array.from({ length: 5 }, (_, i) => i + 1).flatMap((count) =>
    Array.from({ length: 2 ** count }, (_, bits) => Array.from({ length: count }, (_, i) => 1 + ((bits >> i) & 1)))
      .filter((sizes) => sizes.reduce((a, b) => a + b, 0) <= 7)
      .flatMap((sizes) => Array.from({ length: 5 }, (_, clients) => ({ sizes, clients }))));
  it.each(table)("assigns slots for $sizes with $clients clients", ({ sizes, clients }) => {
    const expected = sizes.flatMap((size, i) => new Array<number>(size).fill(1354 + i))
      .map((id, i) => ({ id, slot: `C${i + 1}`, mask: masks[i] }));
    const picked = checkGrants(parsed(idleSample(sizes)), session, sizes.map((_, i) => 1354 + i), clients + 1, deadline);
    if (expected.length <= clients) expect(picked).toBe(`need ${clients + 1} server slots; only ${expected.length} available`);
    else expect(picked).toEqual(expected.slice(0, clients + 1));
  });
});

describe("mission argv plan", () => {
  it("accepts a server-only plan with -noBackend", () => {
    expect(checked({ clients: 0, grants: [1354], serverExtraArgs: ["-noBackend"] }))
      .toMatchObject({ clients: 0, serverExtraArgs: ["-noBackend"] });
  });

  it("builds and freezes the three argv arrays from the two-slot grant and the single-slot grant", () => {
    const grants = checkGrants(parsed(idleSample([2, 1])), session, args.grants, 3, deadline);
    expect(grants).toEqual(resolved.grants);
    const plan = buildPlan(checked({ serverExtraArgs: ["-maxFPS", "50"], clientExtraArgs: ["-someFlag"] }), resolved);
    if (typeof plan === "string") throw new Error(plan);
    expect(plan).toMatchObject({ lane: "W2", port: 2523, runDir: resolved.runDir, deadlineMs: 335_000 });
    expect(plan.peers.map((p) => [p.role, p.n, p.grantId, p.mask, p.window])).toEqual([
      ["server", 0, 1354, 0x000C, "hidden"],
      ["client", 1, 1354, 0x0030, "minimised"],
      ["client", 2, 1355, 0x00C0, "minimised"],
    ]);
    for (const p of plan.peers) {
      expect(p.profile).toBe(join(resolved.runDir, p.n ? `client${p.n}` : "server"));
      expect(p.exe).toBe(join(p.n ? config.gamePath : config.serverPath, p.n ? "ArmaReforgerSteamDiag.exe" : "ArmaReforgerServerDiag.exe"));
      expect(p.argv[p.argv.indexOf("-profile") + 1]).toBe(p.profile);
      expect(p.argv[p.argv.indexOf(p.n ? "-client" : "-addr") + 1]).toBe("127.0.0.1:2523");
      expect(p.argv.filter((a) => a === "-scrDefine")).toHaveLength(1);
      expect(p.argv[p.argv.indexOf("-scrDefine") + 1]).toBe("ENABLE_DIAG");
      expect(p.argv).not.toContain("-config");
      expect(Object.isFrozen(p.argv)).toBe(true);
      expect(() => { (p.argv as string[])[0] = "-config"; }).toThrow(TypeError);
    }
    expect(plan.peers[0].argv.slice(2, 4)).toEqual(["-server", resolved.world]);
    expect(plan.peers[0].argv.slice(-2)).toEqual(["-maxFPS", "50"]);
    expect(plan.peers[1].argv.at(-1)).toBe("-someFlag");
  });

  it("names both lanes when they disagree", () => {
    expect(checkArgs({ ...args, lane: "W1" }, config)).toMatch(/W1.*W2/);
  });

  it.each([
    { world: "relative.ent" }, { world: join(root, "file.conf") }, { missionHeader: "mission.conf" },
    { stack: "a/b" }, { stack: ".." }, { clients: 5 }, { clients: 1.5 }, { grants: [] }, { grants: [1354, 1354] },
    { port: 1023 }, { port: 65536 }, { serverTimeoutSec: 9 }, { joinTimeoutSec: 0 }, { holdSec: 601 },
  ])("refuses an invalid public argument: %j", (overrides) => {
    expect(typeof checkArgs({ ...args, ...overrides }, config)).toBe("string");
  });

  it("uses none when the configured lane is unset and checks the timeout sum", () => {
    expect(checkArgs({ ...args, lane: "none", serverTimeoutSec: 10, joinTimeoutSec: 1, holdSec: 5 }, { ...config, lane: undefined }))
      .toMatchObject({ lane: "none", deadlineMs: 21_000 });
  });

  it.each([
    { clientExtraArgs: ["-scrDefine", "X"], peer: "client1", defines: "ENABLE_DIAG, X" },
    { serverExtraArgs: ["-scrDefine", "X"], clientExtraArgs: ["-scrDefine", "X"], peer: "server", defines: "ENABLE_DIAG, X" },
    { serverExtraArgs: ["-scrDefine", "ENABLE_DIAG"], peer: "server", defines: "ENABLE_DIAG, ENABLE_DIAG" },
  ])("refuses extra define pairs found in the final argv for $peer", ({ peer, defines, ...extras }) => {
    const why = buildPlan(checked(extras), resolved);
    expect(why).toContain(`${peer} defines: ${defines}`);
    expect(why).toContain("script protocol checksum does not match");
  });

  it.each([
    ["--scrDefine", "X"], ["/scrDefine", "X"], ["-scrdefine=X"], ["-scr_define", "X"], ["-scrDefine"], ["-scrDefine", "A,B"],
    ["-scrDefine", "A=B"], ["-scrDefine", "A B"], ["-config"], ["-addons"], ["-profile"], ["-window"],
    ['"'], ["-logsDir"], ["//SaVeDir=elsewhere"], ["+window=1"],
  ])("rejects disallowed extra tokens from %j", (...tokens: string[]) => {
    const bad = checkArgs({ ...args, clientExtraArgs: tokens }, config);
    expect(bad).toMatch(/clientExtraArgs:/);
    expect(bad).toContain(tokens[0]);
  });

  it("refuses stack with addonsDirs, even when the list is empty", () => {
    expect(checkArgs({ ...args, stack: "utr", addonsDirs: [] }, config)).toMatch(/stack and addonsDirs/);
  });

  it("refuses fullscreen in profile sessions", () => {
    expect(checkArgs({ ...args, clientWindow: "fullscreen" }, { ...config, profile: "scripted" })).toMatch(/fullscreen.*profile/);
  });

  it.each(["minimised", "fullscreen"] as const)("sets %s client flags in stdio", (clientWindow) => {
    const plan = buildPlan(checked({ clientWindow }), resolved);
    if (typeof plan === "string") throw new Error(plan);
    const argv = plan.peers[1].argv;
    expect(argv.includes("-window")).toBe(clientWindow === "minimised");
    expect(argv.includes("-nofocus")).toBe(clientWindow === "minimised");
    expect(argv).toContain("-forceupdate");
  });

  it("builds one server with zero clients and uses the resolved mission header", () => {
    const grants = checkGrants(parsed(idleSample([1])), session, [1354], 1, deadline);
    if (typeof grants === "string") throw new Error(grants);
    const header = "{0123456789ABCDEF}Missions/Test.conf";
    const plan = buildPlan(checked({ clients: 0, grants: [1354], missionHeader: header }), { ...resolved, header, grants });
    if (typeof plan === "string") throw new Error(plan);
    expect(plan.peers).toHaveLength(1);
    expect(plan.peers[0].argv.slice(2, 4)).toEqual(["-server", header]);
  });

  it("refuses repeated slots or a mismatched slot mask", () => {
    expect(buildPlan(checked(), { ...resolved, grants: [resolved.grants[0], ...resolved.grants.slice(0, 2)] })).toMatch(/resolved slots/);
    expect(buildPlan(checked(), { ...resolved, grants: [{ ...resolved.grants[0], mask: 0x0030 }, ...resolved.grants.slice(1)] })).toMatch(/resolved slots/);
  });
});

describe("port selection", () => {
  function probes(overrides: Partial<PortProbes> = {}) {
    return { serverAddr: vi.fn(), clientAddr: vi.fn(), liveRecords: vi.fn(), udpBind: vi.fn(), ...overrides };
  }

  it("never moves an explicit busy port and names its holder", async () => {
    const p = probes({ serverAddr: vi.fn(() => "server PID 123") });
    expect(await pickPort(2521, p)).toBe("port 2521 is busy: server PID 123");
    expect(p.serverAddr).toHaveBeenCalledExactlyOnceWith(2521);
    expect(p.udpBind).not.toHaveBeenCalled();
  });

  it("uses the first port that clears every injected probe", async () => {
    const p = probes({ clientAddr: vi.fn((n) => n === 2521 ? "client PID 234" : undefined),
      liveRecords: vi.fn((n) => n === 2522 ? "live run" : undefined), udpBind: vi.fn(async () => undefined) });
    expect(await pickPort(undefined, p)).toBe(2523);
    expect(p.serverAddr).toHaveBeenCalledTimes(3);
    expect(p.serverAddr).toHaveBeenNthCalledWith(1, 2521);
    expect(p.serverAddr).toHaveBeenNthCalledWith(2, 2522);
    expect(p.serverAddr).toHaveBeenNthCalledWith(3, 2523);
    expect(p.udpBind).toHaveBeenCalledExactlyOnceWith(2523);
  });

  it("stops at 2720 when none of the ports can be bound", async () => {
    const p = probes({ udpBind: vi.fn(() => "UDP socket") });
    expect(await pickPort(undefined, p)).toMatch(/no free loopback port/);
    expect(p.udpBind).toHaveBeenCalledTimes(200);
    expect(p.udpBind).toHaveBeenLastCalledWith(2720);
  });

  it("refuses instead of treating a probe error as free", async () => {
    const p = probes({ udpBind: vi.fn(async () => { throw new Error("failed probe"); }) });
    expect(await pickPort(undefined, p)).toMatch(/2521.*could not be verified/);
  });
});
