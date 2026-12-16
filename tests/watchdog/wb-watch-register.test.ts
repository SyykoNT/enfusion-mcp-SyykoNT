import { describe, it, expect, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../../src/config.js";

const home = mkdtempSync(join(tmpdir(), "emcp-wr-home-"));
process.env.USERPROFILE = process.env.HOME = home;

const kills = vi.hoisted(() => [] as unknown[][]);
vi.mock("../../src/utils/lane-process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/lane-process.js")>()),
  endExactProcess: async (...a: unknown[]) => { kills.push(a); },
}));
vi.mock("../../src/utils/process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  isAlive: () => true,
  processInfo: (pid: number) => ({ pid, ppid: 1, cmd: "node.exe C:\\x\\dist\\watchdog\\wb-watch.js --pid 19524", created: 1, exe: process.execPath }),
  readProcessIdentity: async (pid: number) => kills.length
    ? { state: "absent" }
    : { state: "present", identity: { pid, created: 1, exe: process.execPath } },
}));

const { registerWbWatch } = await import("../../src/tools/wb-watch-tool.js");
const { WATCH_DIR } = await import("../../src/watchdog/wb-watch.js");

describe.skipIf(process.platform !== "win32")("wb_watch stop as registered", () => {
  it("ends only the watcher with the verified creation time and image", async () => {
    let handler: (a: unknown) => Promise<{ content: { text: string }[] }> = async () => ({ content: [] });
    registerWbWatch({ registerTool: (_n: string, _s: unknown, h: typeof handler) => (handler = h) } as never, { projectPath: join(home, "projects") } as Config);
    expect(WATCH_DIR.startsWith(home)).toBe(true);
    mkdirSync(WATCH_DIR, { recursive: true });
    writeFileSync(join(WATCH_DIR, "19524.lock"), "600");
    writeFileSync(join(WATCH_DIR, "19524.json"), JSON.stringify({ pid: 19524, watcherPid: 600, owned: false, state: "ok",
      since: 1, updated: 1, actions: [], lastLines: [], autoRecover: false, dismiss: "never" }));
    const r = await handler({ action: "stop", pid: 19524 });
    expect(r.content[0].text).toBe("Stopped watcher PID 600 for Workbench PID 19524.");
    expect(kills).toEqual([[{ pid: 600, created: 1, exe: process.execPath }, 5000]]);
  });
});
