import { describe, it, expect, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const spawnDetached = vi.hoisted(() => vi.fn((_exe: string, _args: string[], _cwd: string, _log?: string) => 1234));
vi.mock("../../src/utils/process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  spawnDetached,
  processInfo: (pid: number) => ({ pid, ppid: 1, cmd: "node.exe", created: 1234 }),
}));

import { parseOwner, startWatcher } from "../../src/watchdog/wb-watch.js";

describe("startWatcher", () => {
  const base = () => ({ pid: 19524, owned: false, host: "127.0.0.1", port: 5775, stateDir: mkdtempSync(join(tmpdir(), "emcp-spawn-")) });

  it("passes --auto only for an automatic watch", () => {
    expect(startWatcher({ ...base(), auto: true })).toBe(1234);
    const withAuto = spawnDetached.mock.calls.at(-1)![1];
    expect(withAuto).toContain("--auto");
    expect(withAuto.slice(withAuto.indexOf("--pid"), withAuto.indexOf("--pid") + 2)).toEqual(["--pid", "19524"]);
    startWatcher(base());
    expect(spawnDetached.mock.calls.at(-1)![1]).not.toContain("--auto");
  });

  it("names this MCP as the owner only for an owned watcher", () => {
    startWatcher({ ...base(), owned: true });
    const args = spawnDetached.mock.calls.at(-1)![1];
    expect(args[args.indexOf("--owner-pid") + 1]).toBe(String(process.pid));
    expect(args[args.indexOf("--owner-created") + 1]).toBe("1234");
    startWatcher(base());
    expect(spawnDetached.mock.calls.at(-1)![1].join(" ")).not.toContain("--owner-");
  });

  it("reads the owner only when both flags are plain decimal integers after a trim", () => {
    expect(parseOwner("10", "1000")).toEqual({ pid: 10, created: 1000 });
    expect(parseOwner(" 10", "1000 ")).toEqual({ pid: 10, created: 1000 });
    for (const bad of [undefined, "", "   ", "abc", "NaN", "Infinity", "0x10", "1e3", "1.5", "-1", "9007199254740993"]) {
      expect(parseOwner("10", bad)).toBeUndefined();
      expect(parseOwner(bad, "1000")).toBeUndefined();
    }
  });
});
