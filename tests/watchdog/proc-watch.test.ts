import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";
import { rmSync } from "../helpers/rm-tree.js";

const url = new URL("../../dist/watchdog/proc-watch.js", import.meta.url);

it("the compiled legacy command always refuses; importing it does nothing", () => {
  const home = mkdtempSync(join(tmpdir(), "emcp-retired-watch-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const state = join(home, ".enfusion-mcp", "watch", "proc");
  mkdirSync(state, { recursive: true });
  const sentinel = join(state, "123.lock");
  writeFileSync(sentinel, "leave alone");
  const node = (args: string[]) => spawnSync(process.execPath, args, {
    cwd: home, env: { ...process.env, HOME: home, USERPROFILE: home, NODE_OPTIONS: "" }, encoding: "utf-8", timeout: 5000,
  });
  const old = ["--pid", "123", "--kind", "server", "--instance", sentinel,
    "--owner-pid", "321", "--owner-started", "456", "--logs-root", home, "--state-dir", state, "--crash-dir", home];
  for (const args of [[], old, [...old, "--creation-time", "789", "--protection-proof", "verified"], ["--pid", "bad", "--kind", "unknown"], ["--state-dir"]]) {
    const r = node([fileURLToPath(url), ...args]);
    expect(r.error).toBeUndefined();
    expect([r.status, r.signal, r.stdout, r.stderr]).toEqual([1, null, "", "proc-watch: background watching is disabled\n"]);
  }
  const imported = node(["--input-type=module", "--eval", `await import(${JSON.stringify(url.href)}); console.log("import intact");`]);
  expect(imported.error).toBeUndefined();
  expect([imported.status, imported.signal, imported.stdout, imported.stderr]).toEqual([0, null, "import intact\n", ""]);
  expect(readdirSync(home, { recursive: true }).sort()).toEqual([
    ".enfusion-mcp", join(".enfusion-mcp", "watch"), join(".enfusion-mcp", "watch", "proc"), join(".enfusion-mcp", "watch", "proc", "123.lock"),
  ]);
  expect(readFileSync(sentinel, "utf-8")).toBe("leave alone");
});
