import { execFileSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Config } from "../../src/config.js";
import { gameCollision, publishGameStart, spawnResult, START_BUSY, takeGameStart, stopGameEntry } from "../../src/utils/generic-proc.js";
import { endEntry, OWNER, pidInstanceFile } from "../../src/utils/instances.js";
import { processInfo, gameImageRows } from "../../src/utils/process.js";

const spec = JSON.parse(process.argv[2]) as {
  out: string; port: number; mode: string; exe: string; cwd: string; profile: string; lane: "W1" | "W2" | "W3"; append: string;
};
const reply = (r: object) => writeFileSync(spec.out, JSON.stringify(r), "utf-8");
const config = { lane: spec.lane, workbenchPath: spec.cwd, workbenchLaneExe: join(spec.cwd, "Lane.exe"), workbenchPort: 5774 + Number(spec.lane.slice(1)), clientProfilesRoot: spec.cwd } as Config;
try {
  const lock = await takeGameStart(spec.port);
  if (lock === "busy") reply({ error: START_BUSY });
  else {
    try {
      const image = basename(spec.exe);
      const collision = await gameCollision(config, { paths: [spec.profile] }, async (names) => (await gameImageRows([image]))
        .filter((p) => p.exe?.toLowerCase() === spec.exe.toLowerCase())
        .map((p) => names.includes(image) ? p : { ...p, exe: undefined }));
      if (collision) reply({ error: collision });
      else if (!lock.alive()) reply({ error: "start lock ended before the first write" });
      else {
        const pause = async (ms: number) => {
          writeFileSync(join(spec.cwd, "mark"), String(process.pid));
          await new Promise(done => setTimeout(done, ms));
        };
        if (spec.mode === "pauseBefore") await pause(90_000);
        if (spec.mode === "helperExit") {
          execFileSync(process.execPath, ["-e", ""], { windowsHide: true });
          await pause(2500);
        }
        appendFileSync(spec.append, `${spec.lane}\n`, "utf-8");
        const { pid, created } = spawnResult(await lock.spawn({ exe: spec.exe, args: ["-profile", spec.profile], cwd: spec.cwd }));
        if (spec.mode === "pauseAfter") await pause(90_000);
        const file = pidInstanceFile(spec.cwd, pid);
        const inst = {
          kind: "client" as const, name: "test", pid, created, startedAt: Date.now(), ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt,
          exe: spec.exe, netApiPort: 5774 + Number(spec.lane.slice(1)), profileDir: spec.profile,
        };
        const error = await publishGameStart(lock, file, inst);
        lock.close();
        if (!error && spec.mode === "stop") {
          const entry = { cls: "own" as const, inst, file, proc: processInfo(pid)! };
          const stopped = spec.lane === "W1" ? await endEntry(entry, true) : await stopGameEntry(entry, config, true, 0);
          if (stopped !== (spec.lane === "W1" ? "stopped" : "ended")) throw new Error(stopped);
        }
        reply(error ? { error } : { pid, file, created });
      }
    } finally {
      lock.close();
    }
  }
} catch (e) {
  reply({ error: (e as Error).message });
}
