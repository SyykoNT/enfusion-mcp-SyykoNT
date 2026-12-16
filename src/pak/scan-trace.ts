import { threadId } from "node:worker_threads";

export const ranOn = new Map<string, Set<number>>();
export const builds = new Map<string, number>();
let tracing = process.env.ENFUSION_SCAN_TRACE === "1";
export const setTracing = (on: boolean) => { tracing = on; };
export const note = (routine: string, key = "") => {
  if (!tracing) return;
  let s = ranOn.get(routine);
  if (!s) ranOn.set(routine, (s = new Set()));
  s.add(threadId);
  const k = `${routine}|${key}`;
  builds.set(k, (builds.get(k) ?? 0) + 1);
};
