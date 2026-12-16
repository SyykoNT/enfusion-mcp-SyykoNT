import { scanPool } from "../../src/pak/scan-pool.js";

export async function workerLog() {
  const threads = new Map<string, number[]>();
  let builds: [string, number][] = [];
  await scanPool.run("ranLog", {}, (c) => {
    for (const [routine, ids] of c.items as [string, number[]][]) threads.set(routine, ids);
    if (c.seq === 0) builds = c.extra.builds;
  });
  return { builds: new Map(builds), threads };
}
