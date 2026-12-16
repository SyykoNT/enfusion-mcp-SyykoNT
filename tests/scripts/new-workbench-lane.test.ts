import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const fixture = fileURLToPath(new URL("./new-workbench-lane.fixture.ps1", import.meta.url));
const nativeFixture = fileURLToPath(new URL("./new-workbench-lane-native.fixture.ps1", import.meta.url));
const script = fileURLToPath(new URL("../../scripts/new-workbench-lane.ps1", import.meta.url));
const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

describe.skipIf(process.platform !== "win32")("offline Workbench lane core", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "emcp-lane-core-")); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  function run(file: string, args: string[]) {
    const result = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file, ...args],
      { cwd: root, encoding: "utf8", timeout: 30_000, windowsHide: true });
    expect(result.error).toBeUndefined();
    return result;
  }

  it.each([
    ["patch", "patches only the two known sites and leaves the source unchanged"],
    ["refuse", "refuses unknown bytes, invalid offsets and out-of-range lanes"],
    ["write", "verifies image, support, manifest and fresh JSON"],
    ["print", "emits an entry and stdio JSON with a placeholder without writing the config"],
    ["unknown", "refuses an unknown source with two apparent sites"],
    ["occupied", "preserves an existing destination"],
    ["existing-config", "merges into a new sibling and preserves the original and optional fields"],
    ["config-invalid", "refuses malformed, duplicate and conflicting existing lanes files"],
    ["config-collision", "refuses to overwrite a generated sibling"],
    ["config-changed", "refuses after the original changes before publication"],
    ["config-changed-after", "reports retained output after the original changes during publication"],
    ["protected", "refuses protected roots before changing them"],
    ["link", "refuses an existing junction"],
    ["substituted", "does not create under an in-place junction substitution"],
    ["occupied-key", "does not copy if identity reservation refuses"],
    ["boot-kept", "accepts kept values only with an owned NET API probe"],
    ["boot-drop", "stops the first run and seeds again before retry"],
    ["boot-recycled-key", "does not seed after the owned key was replaced"],
    ["boot-missing", "refuses a missing identity"],
    ["boot-error", "refuses a read error"],
    ["boot-late", "refuses a late absence"],
    ["boot-foreign", "times out on an unowned listener"],
    ["boot-no-reply", "does not accept a matching PID without an affirmative API reply"],
    ["boot-reused-pid", "does not accept or stop a replacement with the same PID"],
    ["boot-exited", "refuses a process that expires during the read"],
  ])("%s: %s", (testCase) => {
    const result = run(fixture, ["-Case", testCase, "-Root", root]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("");
  });

  function nativeBoundary(testCase: string) {
    const result = run(nativeFixture, ["-Case", testCase, "-Root", root]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("");
  }

  it.each(["image", "registry", "socket"])("native boundary: %s", nativeBoundary);

  it.skipIf(!/^[1-9]\d*$/.test(process.env.EMCP_GRANTED_IMAGE_TESTS ?? "")).each([
    "setup", "setup-observed", "setup-retry", "setup-job-missing",
    "setup-null", "setup-false", "setup-string", "setup-extra", "setup-warning", "setup-error", "setup-suspended-throw",
    "setup-image-changed",
    "setup-listener-false", "setup-listener-throw", "setup-peer-close", "setup-owner-exit", "setup-deadline",
  ])("native boundary: %s", nativeBoundary);

  it("refuses an unknown direct invocation without creating or changing files", () => {
    const workbench = join(root, "tools", "Workbench");
    mkdirSync(workbench, { recursive: true });
    const stock = join(workbench, "ArmaReforgerWorkbenchSteamDiag.exe");
    const bytes = Buffer.from("fake stock");
    writeFileSync(stock, bytes);
    const result = run(script, ["-Lane", "2", "-ToolsPath", join(root, "tools"), "-Destination", join(root, "lane")]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Unsupported Workbench SHA-256/);
    expect(result.stdout).toBe("");
    expect(readdirSync(root)).toEqual(["tools"]);
    expect(readFileSync(stock)).toEqual(bytes);
  });

  it.each(["Rebuild", "BootstrapOnly", "Remove"])("does not admit -%s", (mode) => {
    const result = run(script, [`-${mode}`]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("NamedParameterNotFound");
    expect(readdirSync(root)).toEqual([]);
  });

  it("refuses an explicit zero port instead of applying the default", () => {
    const result = run(script, ["-Lane", "2", "-Port", "0"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Invalid lane port/);
    expect(readdirSync(root)).toEqual([]);
  });
});
