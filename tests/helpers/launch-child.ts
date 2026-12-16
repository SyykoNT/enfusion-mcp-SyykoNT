import { writeFileSync } from "node:fs";
import { basename } from "node:path";
import type { Config } from "../../src/config.js";

const spec = JSON.parse(process.argv[2]) as { mode: "launch" | "spawn-and-die"; out: string; script: string; exe: string; cwd: string; gproj: string; config: Config };
const report = (r: object) => writeFileSync(spec.out, JSON.stringify(r));

const { fileId, holdStart, workbenchRuns } = await import("../../src/utils/lane-process.js");

if (spec.mode === "spawn-and-die") {
  const lock = await holdStart({ script: spec.script });
  if (lock === "busy") throw new Error("busy");
  report({ spawn: await lock.spawn({ exe: spec.exe, id: fileId(spec.exe)!, args: [], cwd: spec.cwd }) });
  process.kill(process.pid, "SIGKILL");
} else {
  const { WorkbenchClient } = await import("../../src/workbench/client.js");
  const c = new WorkbenchClient("127.0.0.1", 1, spec.config);
  c.freeMemory = () => 16 * 2 ** 30;
  c.steamRunning = async () => true;
  c.laneState = async () => ({ answer: "none", noneReason: "no-listener", reason: "nothing listens" });
  c.preflightProbe.listeners = async () => JSON.stringify({ LocalPort: 445, OwningProcess: 4 });
  c.preflightProbe.processes = async () => [];
  c.dialogProbe = async () => [];
  c.pingRun = async () => {};
  c.runs = async () => (await workbenchRuns(spec.config)).filter((r) => r.gproj?.startsWith(spec.config.projectPath));
  c.startLock = async () => {
    const lock = await holdStart({ script: spec.script });
    if (lock === "busy") return lock;
    let reported = false;
    return {
      ...lock,
      spawn: async (r) => {
        const spawn = await lock.spawn(r);
        report({ spawn, exe: basename(r.exe) });
        reported = true;
        return spawn;
      },
      close: () => {
        lock.close();
        if (reported) process.exit(0);
      },
    };
  };
  try {
    const r = await c.ensureRunning(spec.gproj);
    report({ outcome: r });
  } catch (e) {
    report({ refused: (e as Error).message });
  }
  process.exit(0);
}
