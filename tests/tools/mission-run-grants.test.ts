import { execFile, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { freemem, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { Config } from "../../src/config.js";
import { gates, proveGrants, recheckGrant, runStatus, verifyPinned, type VerifiedPin } from "../../src/tools/mission-run-grants.js";
import { beBefore } from "../../src/utils/battleye.js";
import { exactEntry, gameReadRefusal, gameRows, ownGameEntries } from "../../src/utils/generic-proc.js";
import { attributesOf, hold, type Held } from "../../src/utils/held-files.js";
import { readProcessIdentity } from "../../src/utils/process.js";

vi.mock("node:child_process", async (get) => ({ ...await get<object>(), execFile: vi.fn(), spawn: vi.fn() }));
vi.mock("node:dgram", () => ({
  createSocket: () => {
    let ready: () => void;
    return {
      once(event: string, fn: () => void) { if (event === "listening") ready = fn; },
      bind() { ready(); },
      close(done: () => void) { done(); },
    };
  },
}));
vi.mock("node:os", async (get) => ({ ...await get<object>(), freemem: vi.fn() }));
vi.mock("../../src/utils/battleye.js", () => ({ beBefore: vi.fn() }));
vi.mock("../../src/utils/generic-proc.js", async (get) => ({
  ...await get<object>(), gameReadRefusal: vi.fn(), gameRows: vi.fn(), ownGameEntries: vi.fn(), exactEntry: vi.fn(),
}));
vi.mock("../../src/utils/held-files.js", async (get) => ({ ...await get<object>(), attributesOf: vi.fn(), hold: vi.fn() }));
vi.mock("../../src/utils/process.js", async (get) => ({ ...await get<object>(), readProcessIdentity: vi.fn() }));

const session = "ses_db3f405c5ffe20HhlfSnf2Wk82";
const until = "2099-12-06 11:57:53 -05:00";
const idle = `HELD
freeze: not frozen
W1 free (NET API port 5775)
W2 free (NET API port 5776)
W3 free (NET API port 5777)
W4 free (NET API port 5778)
C1 held, id 1354: C1+C2 mask 0x003C held by MissionGateRunner (${session}) until ${until}
C2 held, id 1354: C1+C2 mask 0x003C held by MissionGateRunner (${session}) until ${until}
C3 free (mask 0x00C0)
C4 free (mask 0x0300)
C5 free (mask 0x0C00)
C6 free (mask 0x3000)
C7 free (mask 0xC000)
processes: none
port 5775 (W1): free
port 5776 (W2): free
port 5777 (W3): free
port 5778 (W4): free
free RAM: 28.2 GB`;
const server = String.raw`process ArmaReforgerServerDiag 42328 (server), start 2026-12-06 10:52:56 -05:00, affinity 0x000C, path C:\Program Files (x86)\Steam\steamapps\common\Arma Reforger Server\ArmaReforgerServerDiag.exe: held by id 1354`;
const withServer = idle.replace("processes: none", server);
const foreign = server.replace("42328", "1234").replace("0x000C", "0x0030");
const slot1 = { id: 1354, slot: "C1", mask: 0x000C } as const;
const slot2 = { id: 1354, slot: "C2", mask: 0x0030 } as const;
const pin: VerifiedPin = {
  pid: 42328, created: Date.parse("2026-12-06T10:52:56.417-05:00"),
  exe: String.raw`C:\Program Files (x86)\Steam\steamapps\common\Arma Reforger Server\ArmaReforgerServerDiag.exe`,
  grant: slot1,
};
const grantArgs = { grants: [1354], clients: 1 };
const lock = { alive: () => true };
const deadline = () => Date.now() + 20_000;
const guard = vi.fn();
const release = vi.fn();
let root: string;
let script: string;
let config: Config;
let statusText: string;
let statusError: Error | undefined;
let stderr: string;
let affinity: string;
const port = 2521;
const gameArgs = () => ({ serverExe: join(root, "server.exe"), clientExe: join(root, "client.exe"), clients: 1 });
const foreignClient = { pid: 1234, ppid: 1, cmd: "client.exe", created: pin.created, exe: "client.exe" };

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "mission-run-grants-"));
  script = join(root, "lock script.ps1");
  writeFileSync(script, "not executed");
  writeFileSync(join(root, "server.exe"), "");
  writeFileSync(join(root, "client.exe"), "");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("SystemRoot", process.platform === "win32" ? "C:\\Windows" : "/Windows");
  config = { lockScript: script, lockSession: session } as Config;
  statusText = idle;
  statusError = undefined;
  stderr = "";
  affinity = "12";
  guard.mockResolvedValue(undefined);
  release.mockResolvedValue(undefined);
  vi.mocked(attributesOf).mockResolvedValue(0x80);
  vi.mocked(hold).mockResolvedValue({ guard, release } as unknown as Held);
  vi.mocked(gameRows).mockResolvedValue({ rows: [], unknown: [] });
  vi.mocked(ownGameEntries).mockReturnValue([]);
  vi.mocked(readProcessIdentity).mockResolvedValue({ state: "present", identity: pin });
  vi.mocked(freemem).mockReturnValue(8 * 2 ** 30);
  vi.mocked(execFile).mockImplementation(((_exe: string, args: string[], _options: unknown,
    done: (err: Error | null, out: string, errout: string) => void) => {
    if (args.includes("-File")) done(statusError ?? null, statusText, stderr);
    else if (args.includes("-EncodedCommand")) done(null, affinity, "");
    else throw new Error("unexpected execFile call");
  }) as typeof execFile);
});
afterEach(() => {
  expect(spawn).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
});

it("proves grants and passes the exact R1 grant-slot pairs through; runs only system PowerShell status", async () => {
  const proved = await proveGrants(config, grantArgs, deadline());
  expect(proved).toMatchObject({ grants: [slot1, slot2], script: realpathSync(script), statusText: idle });
  expect(execFile).toHaveBeenCalledExactlyOnceWith(
    join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", realpathSync(script), "status"],
    { windowsHide: true, timeout: expect.any(Number) }, expect.any(Function),
  );
  const options = vi.mocked(execFile).mock.calls[0][2] as { timeout?: number };
  expect(options).not.toHaveProperty("shell");
  expect(options?.timeout).toBeGreaterThan(0);
  expect(options?.timeout).toBeLessThanOrEqual(20_000);
  expect(guard).toHaveBeenCalledExactlyOnceWith("lock script.ps1");
  expect(release).toHaveBeenCalledOnce();
});

it.each([["lockScript", "SCRIPT"], ["lockSession", "SESSION"]] as const)("refuses missing %s", async (key, setting) => {
  delete config[key];
  expect(await proveGrants(config, grantArgs, deadline())).toMatch(`ENFUSION_LOCK_${setting}`);
  expect(execFile).not.toHaveBeenCalled();
});

it.each(["relative", "missing", "directory", "not ps1", "attribute reparse", "attribute unavailable"])("refuses %s script", async (kind) => {
  if (kind === "relative") config.lockScript = "lock.ps1";
  if (kind === "missing") config.lockScript = join(root, "missing.ps1");
  if (kind === "directory") {
    config.lockScript = join(root, "directory.ps1");
    mkdirSync(config.lockScript);
  }
  if (kind === "not ps1") config.lockScript = gameArgs().serverExe;
  if (kind === "attribute reparse") vi.mocked(attributesOf).mockResolvedValue(0x480);
  if (kind === "attribute unavailable") vi.mocked(attributesOf).mockResolvedValue(undefined);
  expect(await runStatus(config, 20_000)).toMatch(/ENFUSION_LOCK_SCRIPT/);
  expect(execFile).not.toHaveBeenCalled();
});

it.skipIf(process.platform !== "win32")("refuses a real Windows junction and a script under it", async () => {
  const target = join(root, "junction-target");
  mkdirSync(target);
  writeFileSync(join(target, "lock script.ps1"), "not executed");
  const junction = join(root, "junction.ps1");
  symlinkSync(target, junction, "junction");
  for (const lockScript of [junction, join(junction, "lock script.ps1")]) {
    expect(await runStatus({ ...config, lockScript }, 20_000)).toMatch(/ENFUSION_LOCK_SCRIPT/);
  }
  expect(execFile).not.toHaveBeenCalled();
});

it.skipIf(process.platform !== "win32")("refuses a real Windows file symlink", async ({ skip }) => {
  const link = join(root, "link.ps1");
  try {
    symlinkSync(script, link, "file");
  } catch (e) {
    if (!["EPERM", "EACCES"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
    skip("Windows file symlink creation is not permitted");
  }
  expect(await runStatus({ ...config, lockScript: link }, 20_000)).toMatch(/ENFUSION_LOCK_SCRIPT/);
  expect(execFile).not.toHaveBeenCalled();
});

it.each(["timeout", "nonzero", "stderr", "empty", "v1", "contradictory", "warning"])("refuses %s status", async (kind) => {
  if (kind === "timeout") statusError = Object.assign(new Error("timed out"), { killed: true });
  if (kind === "nonzero") statusError = Object.assign(new Error("exit 1"), { code: 1 });
  if (kind === "stderr") stderr = "error";
  if (kind === "empty") statusText = "";
  if (kind === "v1") statusText = idle.replace("freeze: not frozen\n", "");
  if (kind === "contradictory") statusText = idle.replace("C2 held, id 1354", "C2 held, id 1355");
  if (kind === "warning") statusText += "\nWARNING: invalid lock record";
  expect(await proveGrants(config, grantArgs, deadline())).toMatch(kind === "warning" ? "WARNING: invalid lock record" : /lock status/);
  expect(execFile).toHaveBeenCalledOnce();
});

it("refuses a copied grant ID of a foreign session", async () => {
  config.lockSession = "someone-else";
  expect(await proveGrants(config, grantArgs, deadline())).toMatch(/another session/);
  expect(execFile).toHaveBeenCalledOnce();
});

it.each(["competing call", "expiry", "wrong slot", "own server", "foreign in addition", "PID reuse", "own slot reuse"] as const)(
  "rechecks with %s", async (kind) => {
    const end = deadline();
    expect(await proveGrants(config, grantArgs, end)).toMatchObject({ grants: [slot1, slot2] });
    statusText = kind === "expiry" ? idle.replaceAll(until, `${until} EXPIRED`)
      : kind === "wrong slot" ? idle
        : kind === "foreign in addition" ? withServer.replace(server, `${server}\n${foreign}`) : withServer;
    if (kind === "PID reuse") {
      vi.mocked(readProcessIdentity).mockResolvedValue({ state: "present", identity: { ...pin, created: pin.created + 1 } });
    }
    const slot = kind === "wrong slot" ? { ...slot2, slot: "C3" as const }
      : kind === "own slot reuse" ? slot1 : slot2;
    const reason = await recheckGrant(config, lock, slot, port, end, kind === "competing call" ? [] : [pin]);
    if (kind === "own server") expect(reason).toBeUndefined();
    else expect(reason).toMatch(kind === "wrong slot" ? /does not hold C3/ : kind === "expiry" ? /EXPIRED/ : /in use/);
    expect(execFile).toHaveBeenCalledTimes(2);
  },
);

it.each(["-addr", "-client="])("refuses a port taken between proof and spawn via %s", async (flag) => {
  expect(await proveGrants(config, grantArgs, deadline())).toMatchObject({ grants: [slot1, slot2] });
  vi.mocked(gameRows).mockResolvedValueOnce({ rows: [{ ...foreignClient, cmd: `game.exe ${flag}${flag.endsWith("=") ? "" : " "}127.0.0.1:${port}` }], unknown: [] });
  expect(await recheckGrant(config, lock, slot1, port, deadline())).toMatch(/port 2521 is busy/);
  expect(execFile).toHaveBeenCalledOnce();
});

it("refuses to recheck without the start lock", async () => {
  expect(await recheckGrant(config, { alive: () => false }, slot1, port, deadline())).toMatch(/start lock is busy/);
  expect(execFile).not.toHaveBeenCalled();
});

it.each(["verified", "affinity", "image", "creation", "not held", "timeout"] as const)("checks live pin: %s", async (kind) => {
  statusText = withServer;
  if (kind === "affinity") affinity = "48";
  if (kind === "image") vi.mocked(readProcessIdentity).mockResolvedValue({ state: "present", identity: { ...pin, exe: `${pin.exe}.other` } });
  if (kind === "creation") vi.mocked(readProcessIdentity).mockResolvedValue({ state: "present", identity: { ...pin, created: pin.created + 1 } });
  if (kind === "not held") statusText = withServer.replace("held by id 1354", "UNACCOUNTED");
  if (kind === "timeout") statusError = new Error("timeout");
  const verdict = await verifyPinned(config, pin, slot1, deadline());
  const failure = { affinity: /affinity/, image: /image-mismatch/, creation: /replaced/, "not held": /not verified as held/, timeout: /timed out/ };
  if (kind === "verified") expect(verdict).toEqual(pin);
  else expect(verdict).toMatch(failure[kind]);
  expect(execFile).toHaveBeenCalledTimes(kind === "image" || kind === "creation" ? 0 : kind === "affinity" ? 1 : 2);
});

it.each(["overlap", "unreadable", "busy lane", "low RAM", "BattlEye", "missing exe", "game read", "clear"] as const)(
  "uses prelaunch gates: %s", async (kind) => {
    const args = gameArgs();
    if (kind === "overlap" || kind === "unreadable") {
      vi.mocked(gameRows).mockResolvedValueOnce({ rows: [], unknown: [] }).mockResolvedValueOnce({ rows: [foreignClient], unknown: [] });
      if (kind === "unreadable") affinity = "";
    }
    if (kind === "busy lane") {
      vi.mocked(ownGameEntries).mockReturnValueOnce([{ proc: foreignClient, cls: "own" }]);
      vi.mocked(exactEntry).mockReturnValue(true);
    }
    if (kind === "low RAM") vi.mocked(freemem).mockReturnValue(5 * 2 ** 30);
    if (kind === "BattlEye") vi.mocked(beBefore).mockReturnValue("BattlEye is running");
    if (kind === "missing exe") args.serverExe = join(root, "missing.exe");
    if (kind === "game read") vi.mocked(gameReadRefusal).mockReturnValue("Game processes cannot be distinguished");
    const reason = await gates(config, args, [slot1, slot2], deadline());
    const failure = { overlap: /overlaps/, unreadable: /could not be read/, "busy lane": /already running/, "low RAM": /6.0 GB needed|6 GB needed/,
      BattlEye: /BattlEye is running/, "missing exe": /Not found/, "game read": /cannot be distinguished/ };
    if (kind === "clear") expect(reason).toBeUndefined();
    else expect(reason).toMatch(failure[kind]);
    expect(execFile).toHaveBeenCalledTimes(kind === "overlap" || kind === "unreadable" ? 1 : 0);
  },
);
