import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { fixture, list, put, redact, type Fixture } from "./runtime-fixture.js";

const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
});

function start(f: Fixture, mode: "end" | "exit" | "stay") {
  const script = join(f.base, "child.mjs");
  const module = pathToFileURL(resolve("src/workbench/runtime-session.ts")).href;
  put(
    script,
    `import { RuntimeSession } from ${JSON.stringify(module)};
const session = new RuntimeSession({ server: {} }, ${JSON.stringify(f.config)});
process.stdout.write((await session.token([])) + "\\n");
if (process.argv[2] === "exit") process.exit(0);
if (process.argv[2] === "stay") setInterval(() => {}, 1000);
`
  );
  const env = { ...process.env, USERPROFILE: f.base, HOME: f.base, ENFUSION_WORKBENCH_PROFILE: f.profileRoot };
  const child = spawn(process.execPath, ["--import", "tsx", script, mode], { env, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let out = "";
  let err = "";
  child.stdout!.on("data", (d) => (out += d));
  child.stderr!.on("data", (d) => (err += d));
  const closed = new Promise<number | null>((done) => child.on("close", done));
  const token = new Promise<string>((done, fail) => {
    child.stdout!.on("data", () => out.includes("\n") && done(out.trim()));
    child.on("close", () => (out.includes("\n") ? done(out.trim()) : fail(new Error(redact(err)))));
  });
  return { child, token, closed, stderr: () => redact(err) };
}

const data = (f: Fixture) => list(join(f.base, ".enfusion-mcp"));

describe.runIf(process.platform === "win32")("process end", () => {
  it.each(["end", "exit"] as const)("leaves the token file, with one line naming the folder, when the process does %s", async (mode) => {
    const f = fixture();
    const run = start(f, mode);
    expect(/^[0-9a-f]{32}$/.test(await run.token)).toBe(true);
    expect(await run.closed).toBe(0);
    expect(list(f.tokenDir)).toEqual(["<token>.token"]);
    const lines = run.stderr().split("\n").filter((l) => l.includes("token file"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`left in ${f.tokenDir};`);
    expect(lines[0]).not.toContain("<token>");
    expect(lines[0]).not.toContain(".token");
    expect(data(f)).toEqual([]);
  }, 60_000);

  it("leaves a killed process's token file, also after a later process's use", async () => {
    const f = fixture();
    const first = start(f, "stay");
    const dead = await first.token;
    first.child.kill("SIGKILL");
    await first.closed;
    const later = start(f, "end");
    await later.token;
    expect(await later.closed).toBe(0);
    expect(list(f.tokenDir)).toEqual(["<token>.token", "<token>.token"]);
    expect(existsSync(join(f.tokenDir, `${dead}.token`))).toBe(true);
    expect(data(f)).toEqual([]);
  }, 90_000);
});
