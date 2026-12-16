import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { workbenchBuildNotice } from "../../src/utils/workbench-build-notice.js";

const name = "enfusion-mcp-syykont";
const hash = createHash("sha256").update("stock A").digest("hex");
const release = { name, version: "0.20.0", workbenchBuilds: [hash] };
const endpoint = "https://registry.npmjs.org/enfusion-mcp-syykont/latest";
const transport = vi.fn<typeof fetch>();
let root: string;
let stock: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "emcp-build-notice-"));
  stock = join(root, "ArmaReforgerWorkbenchSteamDiag.exe");
  writeFileSync(stock, "stock A");
  transport.mockReset();
  vi.stubGlobal("fetch", transport);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "win32")("exact stock build notice", () => {
  it("requests only a fixed manifest, matches local bytes and leaves no writes", async () => {
    transport.mockImplementation(async () => Response.json({ ...release, dist: { tarball: "https://example.invalid/" }, scripts: { install: "irrelevant" } }));
    const when = new Date("2026-01-01T00:00:00Z");
    utimesSync(stock, when, when);
    expect(await workbenchBuildNotice(stock, "0.9.100")).toBe(`${name} 0.20.0 lists the exact SHA-256 of the configured stock Workbench executable.`);
    expect(transport.mock.calls).toEqual([[endpoint, { method: "GET", credentials: "omit", redirect: "error", signal: expect.any(AbortSignal) }]]);
    expect(readFileSync(stock, "utf8")).toBe("stock A");
    expect(readdirSync(root)).toEqual(["ArmaReforgerWorkbenchSteamDiag.exe"]);
    const before = statSync(stock);
    writeFileSync(stock, "stock B");
    utimesSync(stock, when, when);
    expect(statSync(stock)).toMatchObject({ size: before.size, mtimeMs: before.mtimeMs });
    expect(await workbenchBuildNotice(stock, "0.9.100")).toBeUndefined();
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it.each([
    { name: `${name}-other` }, { version: "0.16.0" }, { version: "0.15.99" },
    { version: "0.020.0" }, { version: "0.20.0-rc.1" }, { version: "0.20.0\n" },
    { version: "99999999999999999.0.0" },
    { workbenchBuilds: undefined }, { workbenchBuilds: hash }, { workbenchBuilds: [hash.slice(1)] },
    { workbenchBuilds: [`${hash}\n`] }, { workbenchBuilds: [hash, 17] },
    { workbenchBuilds: [hash, hash.toUpperCase()] }, { workbenchBuilds: ["0".repeat(64)] },
  ])("refuses invalid, ambiguous or inexact manifest fields: %j", async bad => {
    transport.mockResolvedValue(Response.json({ ...release, ...bad }));
    expect(await workbenchBuildNotice(stock, "0.16.0")).toBeUndefined();
  });

  it.each([
    () => new Response("{"),
    () => new Response(JSON.stringify(release).replace('{"name"', '{"na\\u006de":"another-package","name"')),
    () => new Response(new Uint8Array([255])),
    () => new Response(JSON.stringify(release), { status: 404 }),
    () => Response.redirect("https://example.invalid/"),
    () => new Response(JSON.stringify(release), { headers: { "content-length": String(1024 * 1024 + 1) } }),
    () => new Response(JSON.stringify(release) + " ".repeat(1024 * 1024)),
  ])("refuses a malformed, redirected, failed or oversize reply (%#)", async response => {
    transport.mockResolvedValue(response());
    expect(await workbenchBuildNotice(stock, "0.16.0")).toBeUndefined();
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("refuses an offline lookup quietly and does not retry", async () => {
    transport.mockRejectedValue(new Error("offline"));
    expect(await workbenchBuildNotice(stock, "0.16.0")).toBeUndefined();
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("aborts at five seconds, including after reply headers (%s)", async afterHeaders => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let requested!: () => void;
    const request = new Promise<void>(resolve => { requested = resolve; });
    transport.mockImplementation(async (_url, init) => {
      const signal = init!.signal!;
      requested();
      if (afterHeaders) {
        return new Response(new ReadableStream({
          start(controller) { signal.addEventListener("abort", () => controller.error(signal.reason), { once: true }); },
        }));
      }
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    });
    const pending = workbenchBuildNotice(stock, "0.16.0");
    await request;
    const signal = transport.mock.calls[0][1]!.signal!;
    await vi.advanceTimersByTimeAsync(4999);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.aborted).toBe(true);
    expect(await pending).toBeUndefined();
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("makes no request for a missing source, directory, UNC path or invalid installed version", async () => {
    for (const source of [join(root, "missing.exe"), root, "\\\\remote.invalid\\stock.exe"]) {
      expect(await workbenchBuildNotice(source, "0.16.0")).toBeUndefined();
    }
    expect(await workbenchBuildNotice(stock, "unknown")).toBeUndefined();
    expect(transport).not.toHaveBeenCalled();
  });
});

it("checks pinned table equality and refuses extra, missing or different manifest hashes", () => {
  const repo = fileURLToPath(new URL("../../", import.meta.url));
  const check = join("scripts", "check-workbench-builds.mjs");
  mkdirSync(join(root, "scripts"));
  for (const filename of [check, join("scripts", "new-workbench-lane.ps1")]) {
    copyFileSync(join(repo, filename), join(root, filename));
  }
  const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
  const run = () => spawnSync(process.execPath, [check], { cwd: root, encoding: "utf8", windowsHide: true });
  writeFileSync(join(root, "package.json"), JSON.stringify(pkg));
  expect(run().status).toBe(0);
  for (const builds of [[...pkg.workbenchBuilds, hash.toUpperCase()], [], [hash.toUpperCase()]]) {
    writeFileSync(join(root, "package.json"), JSON.stringify({ ...pkg, workbenchBuilds: builds }));
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("REFUSED package.json workbenchBuilds does not match");
  }
});
