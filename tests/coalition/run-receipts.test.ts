import { closeSync, mkdtempSync, openSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  clientReceipt, errorSet, exitLine, missionReport, mountMap, productionVerdict, referenceCheck, selfCheck, testVerdict,
  type ProductionReference, type ReferenceInputs,
} from "../../src/coalition/run-receipts.js";
import { rplErrors, type ErrorSet } from "../../src/coalition/run-receipts.js";
import { LogCursor } from "../../src/utils/logwatch.js";

const log = (...lines: string[]) => lines.map((line) => `${line}\n`).join("");

const witness = String.raw`01:46:06.480 ENGINE       : FileSystem: Adding relative directory 'C:\Reforger Work\test-addons\mission-roots\dstool-15-cand-9374\addons\UTRDSWitness' to filesystem under name UTRDSWitness`;
const framework = String.raw`01:46:06.480 ENGINE       : FileSystem: Adding relative directory 'C:\Reforger Work\test-addons\mission-roots\dstool-15-cand-9374\addons\COALITIONFramework' to filesystem under name COALITIONFramework`;
const scan = "01:46:06.478  ENGINE       : gproj: 'C:/Reforger Work/test-addons/mission-roots/dstool-15-cand-9374/addons/UTRDSWitness/addon.gproj' guid: '4BDE81A934D2CB70'";
const logs = String.raw`01:46:06.307 ENGINE       : FileSystem: Adding relative directory 'C:\Reforger Work\test-addons\mission-roots\dstool-15-cand-9374\evidence\server\logs' to filesystem under name logs`;
const profile = String.raw`01:46:06.307 ENGINE       : FileSystem: Adding relative directory 'C:\Reforger Work\test-addons\mission-roots\dstool-15-cand-9374\evidence\server\profile\profile' to filesystem under name profile`;
const listen = "01:46:17.878 NETWORK      : Starting RPL server, listening on address 127.0.0.1:2964, fastValidation=false";
const online = "01:46:18.246 DEFAULT      : Entered online game state.";
const admitted = "01:47:48.136   NETWORK      : Players connected: 1 / 1";
const serverConnected = "01:47:40.973  RPL          : Server event Connected (identity=0x00000000)";
const updating = "01:47:48.136   NETWORK      : ### Updating player: PlayerId=1, Name=$yykoNT, rplIdentity=0x00000000, IdentityId=00000000-0000-0000-0000-000000000000";
const disconnected = "01:48:06.842 NETWORK      : Player disconnected: connectionID=0";
const vme = log(
  "01:47:48.121   SCRIPT    (E): Virtual Machine Exception",
  "",
  "Reason: Dedicated server is not correctly configured to connect to the BI backend.",
  "See https://community.bistudio.com/wiki/Arma_Reforger:Server_Config#publicAddress",
  "",
  "Class:      'CRF_LoggingManager'",
  "Function: 'GetPlayerIdentityId'",
  "Stack trace:",
  "Scripts/Game/Utilities/SCR_PlayerIdentityUtils.c:40 Function GetPlayerIdentityId",
  "Scripts/Game/!Systems/Core/Managers/Gamemode/Misc/CRF_LoggingManager.c:279 Function OnPlayerConnected",
  "Scripts/Game/GameMode/SCR_BaseGameMode.c:915 Function OnPlayerConnected",
);
const faction11 = "01:46:17.757      SCRIPT    (E): 'SCR_Faction' is trying to set friendly factions on init but '11' is not a valid SCR_Faction!";
const faction12 = "01:46:17.757      SCRIPT    (E): 'SCR_Faction' is trying to set friendly factions on init but '12' is not a valid SCR_Faction!";
const cacheFirst = "01:46:20.983 SCRIPT    (E): [CRF_CacheHunt] Cache prefab '{66F430BAD8FD6BB7}Prefabs/Props/Military/Arsenal/AmmoBoxes/CRF_CacheHunt_Cache.et' has no SCR_DamageManagerComponent. It can never be destroyed, so the objective will not complete.";
const cacheAgain = "01:46:20.990 SCRIPT    (E): [CRF_CacheHunt] Cache prefab '{66F430BAD8FD6BB7}Prefabs/Props/Military/Arsenal/AmmoBoxes/CRF_CacheHunt_Cache.et' has no SCR_DamageManagerComponent. It can never be destroyed, so the objective will not complete.";
const invalidPrefab = '21:23:50.406         RPL       (E): Attempting to insert an entity with invalid prefab resource GUID @"{A4109BDDE279A70B}".';
const otherRpl = "13:43:22.017 RPL       (E): Attempting to send an RPC through unregistred item. itemType='script::Game::SCR_MapMarkerManagerComponent', rpc='RPC_DoAddStaticMarker'";

const clientStart = "01:47:34.293 ENGINE       : FileSystem: Adding relative directory 'C:\\Reforger Work\\test-addons\\mission-roots\\dstool-15-cand-9374\\evidence\\c1\\logs' to filesystem under name logs";
const connected = "01:47:40.993 RPL          : Client event Connected";
const clientOnline = "01:47:47.107 DEFAULT      : Entered online game state.";
const neverAdmitted = log(
  "14:52:11.648 RPL          : Server L2 recv Disconnect (identity=0x00000000, group=4, reason=3)",
  "14:52:11.654  RPL          : Server event Disconnected (identity=0x00000000, group=4, reason=3)",
);
const source = "07:32:50.984   NETWORK   (E): RplConnection::ValidationError remote script source code checksum does not match! local=0xDD52F0B2B867527C remote=0xE03EFB8934C5F08B";
const protocol = "15:42:08.662   NETWORK   (E): RplConnection::ValidationError script protocol checksum does not match! local=0xA86C439F7EC90315 remote=0x527A9323F43FA2B";
const done = "03:36:56.574      SCRIPT       : [UTR_SELFCHECK] DONE passed=481 failed=0";

const kick = "08:54:42.208 DEFAULT   (E): Kicked from game. group=6 reason=2";
const duplicate = "08:54:42.208 SCRIPT       : string strDetail = 'Kick cause code: group=6 'PLAYER_MANAGER', reason=2 'DUPLICATE_PLAYER_IDENTITY''";
const serverDuplicate = "08:54:37.457   DEFAULT   (W): Another connected player with the same identity found. Dropping this connection request and disconnecting the client";
const zeroCount = admitted.replace("1 / 1", "0 / 0");
const doneFailed = done.replace("failed=0", "failed=1");
const otherTag = done.replace("UTR_SELFCHECK", "OTHER_SELFCHECK");

const client = {
  serverSinceCursor: log(admitted),
  clientText: log(clientStart, connected, clientOnline),
  clientLogMissing: false,
  expectedCount: 1,
  othersInFlight: false,
};
const exit = { code: 0, at: 123, beforeTeardown: true };
const current: ReferenceInputs = {
  schemaVersion: 1, world: "world.ent", header: "header.conf", stack: { name: "stack", hash: "hash" },
  defines: ["ENABLE_DIAG"], exeVersions: { server: "1.9.0.42", client: "1.9.0.42" }, clients: 1, holdSec: 30,
};
const reference: ProductionReference = { ...current, verdict: "BASELINE", teardownProved: true, errors: {} };
const started = log(listen, online);
const windowed = (before: string, during = "", after = "") => {
  const [pre, mid, post] = [before, during, after].map((text) => text.replaceAll("\n", "\r\n"));
  return {
    serverText: pre + mid + post,
    hold: { startOffset: Buffer.byteLength(pre), endOffset: Buffer.byteLength(pre + mid) },
  };
};

const legacyErrors = (errors: ErrorSet) =>
  Object.fromEntries(Object.entries(errors).map(([signature, { count, owners }]) => [signature, { count, owners }]));
const readErrors = errorSet;
const legacyErrorSet = (...args: Parameters<typeof errorSet>) => legacyErrors(errorSet(...args));
const legacyProductionVerdict = (input: Parameters<typeof productionVerdict>[0]) => {
  const verdict = productionVerdict(input);
  return { ...verdict, errors: legacyErrors(verdict.errors) };
};

describe("mission run receipts", () => {
  it("maps relative mounts, not gproj scans", () => {
    expect([...mountMap(log(witness, framework, scan)).keys()]).toEqual(["UTRDSWitness", "COALITIONFramework"]);
  });

  it("ignores log and profile aliases", () => {
    expect(mountMap(log(logs, profile)).size).toBe(0);
  });

  it("attributes a counted join by sequence and times it from the first client log timestamp", () => {
    expect(clientReceipt(client)).toMatchObject({ joined: true, attribution: "attributed by sequence", seconds: 13.843 });
  });

  it("does not use a count before the spawn cursor", () => {
    expect(clientReceipt({ ...client, serverSinceCursor: "" })).toMatchObject({ joined: false, causes: ["join unproven"] });
  });

  it("does not claim unrelated admission with no online line", () => {
    expect(clientReceipt({ ...client, clientText: log(connected) })).toMatchObject({ joined: false, causes: ["join unproven"] });
  });

  it("does not attribute admission while another client is in flight", () => {
    expect(clientReceipt({ ...client, othersInFlight: true })).toMatchObject({ joined: false, causes: ["join unproven"] });
  });

  it("refuses a caller-proven identifier mismatch without assuming the reused connectionID is unique", () => {
    expect(clientReceipt({ ...client, connectionMismatch: true })).toMatchObject({ joined: false, causes: ["join unproven"] });
  });

  it("refuses a replaced log even when its text looks healthy", () => {
    const dir = mkdtempSync(join(tmpdir(), "run-receipts-"));
    try {
      const file = join(dir, "console.log");
      writeFileSync(file, client.serverSinceCursor);
      const cursor = new LogCursor(file, "start", undefined, { noRewind: true, identity: statSync(file, { bigint: true }) });
      renameSync(file, join(dir, "previous.log"));
      writeFileSync(file, client.serverSinceCursor);
      expect(() => cursor.read()).toThrow("log replaced");
      expect(clientReceipt({ ...client, logReplaced: true })).toMatchObject({ joined: false, causes: ["log replaced"] });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("reports a child that died before creating a log", () => {
    expect(clientReceipt({ ...client, clientText: "", clientLogMissing: true })).toMatchObject({ joined: false, causes: ["no client log"] });
  });

  it("refuses client-side and server-side duplicate drops despite apparent admission", () => {
    expect(clientReceipt({ ...client, clientText: client.clientText + log(kick, duplicate) }))
      .toMatchObject({ joined: false, kicks: [kick], causes: ["duplicate identity", "join unproven"] });
    expect(clientReceipt({ ...client, serverSinceCursor: client.serverSinceCursor + log(serverDuplicate) }))
      .toMatchObject({ joined: false, kicks: [serverDuplicate], causes: ["duplicate identity", "join unproven"] });
  });

  it.each([[source, "source"], [protocol, "protocol"]])("quotes checksum kicks and names the define pointer (%s)", (line, kind) => {
    expect(clientReceipt({ ...client, serverSinceCursor: client.serverSinceCursor + log(line) }))
      .toMatchObject({ joined: false, kicks: [line], causes: [expect.stringContaining(`script ${kind} checksum mismatch (ENABLE_DIAG)`), "join unproven"] });
  });

  it("identifies the connected, never admitted loop", () => {
    expect(clientReceipt({ ...client, serverSinceCursor: neverAdmitted, clientText: log(connected) }).causes)
      .toEqual(["connected, never admitted", "join unproven"]);
    expect(clientReceipt({ ...client, serverSinceCursor: neverAdmitted + client.serverSinceCursor }).joined).toBe(false);
  });

  it("attributes a count drop during hold to a kick or early exit, not a teardown exit", () => {
    const hold = { serverText: log(zeroCount), clientText: "" };
    expect(clientReceipt({ ...client, hold: { ...hold, clientText: log(kick) } })).toMatchObject({ joined: true, disconnect: "attributed: client kicked", kicks: [kick] });
    expect(clientReceipt({ ...client, hold: { ...hold, exit } }).disconnect).toBe(`attributed: ${exitLine(exit)}`);
    expect(clientReceipt({ ...client, hold: { ...hold, exit: { ...exit, beforeTeardown: false } } }).disconnect).toBe("unattributed disconnect");
    expect(exitLine({ ...exit, code: undefined, signal: "SIGTERM" })).toBe("exit signal=SIGTERM at 123 before teardown");
    expect(exitLine(exit)).toBe("exit code=0 at 123 before teardown");
  });

  it("reports an unattributed disconnect without requiring a subsequent player count", () => {
    expect(clientReceipt({ ...client, hold: { serverText: log(disconnected), clientText: "" } }).disconnect).toBe("unattributed disconnect");
  });

  it("records one, multiple, unresolved, or no file owners", () => {
    const errorSet = legacyErrorSet;
    const attribute = (files: readonly string[]) => files.find((path) => path.endsWith("CRF_LoggingManager.c")) ? ["CRF"] : [];
    expect(Object.values(errorSet(vme, attribute))).toEqual([{ count: 1, owners: ["CRF"] }]);
    expect(Object.values(errorSet(vme, () => ["Lobby", "CRF", "CRF"]))).toEqual([{ count: 1, owners: ["CRF", "Lobby"] }]);
    expect(Object.values(errorSet(vme))).toEqual([{ count: 1, owners: ["unresolved"] }]);
    expect(Object.values(errorSet(log(faction11), attribute))).toEqual([{ count: 1, owners: ["no file"] }]);
  });

  it("counts repeated exact signatures but keeps different numbered messages separate", () => {
    const errors = errorSet(log(cacheFirst, cacheAgain, faction11, faction12));
    expect(Object.values(errors).map(({ count }) => count)).toEqual([2, 1, 1]);
    expect(Object.keys(errors)[0]).toBe(cacheFirst.slice(13));
  });

  it("includes engine fatal patterns even when not script errors", () => {
    const errorSet = legacyErrorSet;
    expect(Object.values(errorSet(log(source.replace("(E)", "(F)"))))).toEqual([{ count: 1, owners: ["no file"] }]);
  });

  it("detects an occurrence in hold of a signature already seen before hold", () => {
    const productionVerdict = legacyProductionVerdict;
    const run = windowed(started + log(cacheFirst, online.replace("online", "©nline")), log(cacheAgain));
    const verdict = productionVerdict(run);
    expect(verdict).toMatchObject({ status: "FAIL", failures: [expect.stringContaining("not silent during hold")] });
    expect(Object.values(verdict.errors)).toEqual([{ count: 1, owners: ["no file"] }]);
  });

  it.each([
    [log(done), true], [log(done, doneFailed), false], ["", false], [log(otherTag), false],
  ] as const)("checks the last DONE for the requested tag (%s)", (text, passed) => {
    expect(selfCheck(text, "UTR").passed).toBe(passed);
  });

  it("passes the production comparison with a compatible reference and no DONE", () => {
    const run = windowed(started + log(cacheFirst), log(admitted), log(cacheAgain));
    const baseline = productionVerdict(run);
    expect(productionVerdict({ ...run, current, reference: { ...reference, errors: baseline.errors } }).status).toBe("PASS");
  });

  it("captures a baseline without claiming equality", () => {
    expect(productionVerdict(windowed(started, log(admitted))))
      .toMatchObject({ status: "BASELINE", note: "baseline captured, equality not checked" });
  });

  it("names missing listen, hold noise, differing owners and counts, and both added and missing signatures", () => {
    const run = windowed(log(online, faction11) + vme + vme, log(cacheAgain));
    const errors = errorSet(vme + log(faction12), () => ["Lobby"]);
    const verdict = productionVerdict({ ...run, current, reference: { ...reference, errors }, attribute: () => ["CRF"] });
    expect(verdict.status).toBe("FAIL");
    expect(verdict.failures).toEqual(expect.arrayContaining([
      "listen line missing", expect.stringContaining("not silent during hold"), expect.stringContaining("count differs"),
      expect.stringContaining("owners differ"), expect.stringContaining("signature missing"), expect.stringContaining("signature added"),
    ]));
  });

  it.each([
    ["verdict", { verdict: "FAIL" }], ["testAddon", { testAddon: "UTRDSWitness" }],
    ["stack.hash", { stack: { name: "stack", hash: "other" } }], ["world", { world: "elsewhere.ent" }],
    ["stack.name", { stack: { name: "other", hash: "hash" } }], ["header", { header: "other.conf" }],
    ["defines", { defines: [] }], ["exeVersions", { exeVersions: { ...current.exeVersions, client: "1.8.0.13" } }],
    ["clients", { clients: 2 }], ["holdSec", { holdSec: 31 }], ["teardown", { teardownProved: false }], ["schemaVersion", { schemaVersion: 2 }],
  ] as const)("refuses an incompatible reference and names %s", (field, change) => {
    const incompatible = { ...reference, ...change };
    expect(referenceCheck(incompatible, current)).toEqual([field]);
    expect(productionVerdict({ ...windowed(started), current, reference: incompatible }))
      .toMatchObject({ status: "FAIL", failures: [`incompatible reference: ${field}`] });
  });

  const mountExpectation = { id: "UTRDSWitness", folder: mountMap(log(witness)).get("UTRDSWitness")! };
  const inTestMode = (text: string, after = "") => testVerdict({
    ...windowed(text, "", after), tag: "UTR", mounts: mountMap(text + after), expectedTestMount: mountExpectation,
  });

  it("passes test mode on a verified mount, listen and DONE, with no comparison", () => {
    const errorSet = (text: string) => readErrors(windowed(log(witness, listen, done) + text).serverText);
    expect(inTestMode(log(witness, listen, done, faction11)))
      .toMatchObject({ status: "PASS", failures: [], errors: errorSet(log(faction11)) });
  });

  it.each([
    [log(framework.replace(/under name COALITIONFramework$/, "under name UTRDSWitness"), listen, done), "test mount missing or wrong folder"],
    [log(scan, listen, done), "test mount missing or wrong folder"],
    [log(witness, listen), "self-check DONE missing or failed"],
    [log(witness, done), "listen line missing"],
  ])("names the missing test-mode condition: %s", (text, condition) => {
    expect(inTestMode(text)).toMatchObject({ status: "FAIL", failures: [expect.stringContaining(condition)] });
  });

  it("ignores a DONE after the hold cutoff and rejects contradictory mounts", () => {
    const ambiguous = framework.replace(/under name COALITIONFramework$/, "under name UTRDSWitness");
    expect(inTestMode(log(witness, listen), log(done)).status).toBe("FAIL");
    expect(inTestMode(log(witness, ambiguous, listen, done)).status).toBe("FAIL");
    expect(inTestMode(log(witness.replace("\\addons\\", "\\addons\\other\\..\\"), listen, done)).status).toBe("FAIL");
  });

  it("fails on unreadable logs", () => {
    expect(productionVerdict({ serverText: undefined })).toMatchObject({ status: "FAIL", failures: ["log unreadable"] });
    expect(testVerdict({ serverText: undefined, tag: "UTR", mounts: new Map(), expectedTestMount: mountExpectation }))
      .toMatchObject({ status: "FAIL", failures: ["log unreadable"] });
  });

  it("ignores a partial last line, including when it looks like valid evidence", () => {
    expect(clientReceipt({ ...client, serverSinceCursor: admitted }).joined).toBe(false);
    expect(errorSet(cacheFirst)).toEqual({});
    expect(selfCheck(done, "UTR").passed).toBe(false);
    expect(mountMap(witness).size).toBe(0);
  });

  it("marks F7.5 as unverified without inventing a positive pattern", () => {
    expect(missionReport(started)).toEqual({ text: "not present in this log", verified: false });
  });

  it("reads from a live write handle, then reads the completed partial line after a further write", () => {
    const dir = mkdtempSync(join(tmpdir(), "run-receipts-"));
    try {
      const file = join(dir, "console.log");
      const writer = openSync(file, "w");
      try {
        writeSync(writer, log(listen) + online);
        const reader = new LogCursor(file, "start", undefined, { noRewind: true });
        expect(reader.read()).toEqual([listen]);
        expect(reader.cursor).toBe(Buffer.byteLength(log(listen)));
        writeSync(writer, "\n" + log(admitted));
        expect(reader.read()).toEqual([online, admitted]);
      } finally { closeSync(writer); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("mission run receipt evidence", () => {
  it("records the original stack in parser order at the byte offset of the error", () => {
    const prefix = log(listen);
    expect(Object.values(errorSet(prefix + vme, () => ["Other"]))[0]).toEqual({
      count: 1, owners: ["Other"],
      occurrences: [{ offset: Buffer.byteLength(prefix), frames: [
        { file: "Scripts/Game/Utilities/SCR_PlayerIdentityUtils.c", line: 40, function: "GetPlayerIdentityId" },
        { file: "Scripts/Game/!Systems/Core/Managers/Gamemode/Misc/CRF_LoggingManager.c", line: 279, function: "OnPlayerConnected" },
        { file: "Scripts/Game/GameMode/SCR_BaseGameMode.c", line: 915, function: "OnPlayerConnected" },
      ] }],
    });
  });

  it("counts repeated errors at their UTF-8 byte offsets in CRLF text", () => {
    const prefix = windowed(log(online.replace("online", "\u00e9nline"))).serverText;
    const repeated = windowed(log(faction11)).serverText;
    expect(Object.values(errorSet(prefix + repeated + repeated))[0]).toEqual({
      count: 2, owners: ["no file"], occurrences: [
        { offset: Buffer.byteLength(prefix), frames: [] },
        { offset: Buffer.byteLength(prefix + repeated), frames: [] },
      ],
    });
  });

  it("keeps fatal patterns without frames", () => {
    expect(Object.values(errorSet(log(source.replace("(E)", "(F)"))))[0]).toEqual({
      count: 1, owners: ["no file"], occurrences: [{ offset: 0, frames: [] }],
    });
  });

  it("adds a file-only frame for an error that needs the file fallback", () => {
    const file = "Scripts/Game/Utilities/SCR_PlayerIdentityUtils.c";
    const error = `${faction11} '${file}'`;
    expect(Object.values(errorSet(log(error), ([path]) => [path]))[0]).toEqual({
      count: 1, owners: [file], occurrences: [{ offset: 0, frames: [{ file }] }],
    });
  });

  it("echoes both cursor ranges and attributes a local join by sequence", () => {
    const serverCursor = { start: 3, end: 43 };
    const clientCursor = { start: 0, end: 87 };
    expect(clientReceipt({ ...client, serverCursor, clientCursor })).toMatchObject({
      joined: true, attributionMode: "sequence", cursors: { server: serverCursor, client: clientCursor },
    });
  });

  it("leaves identity evidence absent when not joined", () => {
    const receipt = clientReceipt({ ...client, serverSinceCursor: log(serverConnected, updating) });
    expect(receipt).toMatchObject({ joined: false, attributionMode: "sequence" });
    expect(receipt).not.toHaveProperty("identityCorrelated");
  });

  it("omits cursors when either or both are missing", () => {
    expect(clientReceipt(client)).not.toHaveProperty("cursors");
    expect(clientReceipt({ ...client, serverCursor: { start: 0, end: 4 } })).not.toHaveProperty("cursors");
  });

  function expectIdentity(serverSinceCursor: string, identityCorrelated: string) {
    const receipt = clientReceipt({ ...client, serverSinceCursor });
    expect(receipt).toMatchObject({ joined: true, attributionMode: "sequence", identityCorrelated });
    expect(JSON.stringify(receipt)).not.toMatch(/IdentityId|rplIdentity|0x[\da-f]+|\$yykoNT|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}/i);
  }

  it("reports zero identity without returning the log's identity or player name", () => {
    expectIdentity(log(serverConnected, updating, admitted), "zero");
  });

  it("reports nonzero identity without returning it", () => {
    const nonzero = updating.replace(/0$/, "1");
    expectIdentity(log(serverConnected, nonzero, admitted), "nonzero");
  });

  it.each([
    ["two Connected events", log(serverConnected, serverConnected, updating, admitted)],
    ["two player updates", log(serverConnected, updating, updating, admitted)],
    ["different RPL identities", log(serverConnected, updating.replace("0x00000000", "0x00000001"), admitted)],
    ["player update after admission", log(serverConnected, admitted, updating)],
    ["no pair", log(admitted)],
  ])("reports uncorrelated for %s", (_label, serverText) => {
    expectIdentity(serverText, "uncorrelated");
  });

  it("lists only timestamped RPL errors with raw lines, kinds and byte offsets", () => {
    const prefix = windowed(log(serverConnected, source)).serverText;
    const first = windowed(log(invalidPrefab)).serverText;
    expect(rplErrors(prefix + first + log(otherRpl))).toEqual([
      { offset: Buffer.byteLength(prefix), line: invalidPrefab, kind: "invalidPrefab" },
      { offset: Buffer.byteLength(prefix + first), line: otherRpl, kind: "other" },
    ]);
  });

  it("ignores a partial RPL error at the end", () => {
    expect(rplErrors(log(serverConnected) + invalidPrefab)).toEqual([]);
  });
});
