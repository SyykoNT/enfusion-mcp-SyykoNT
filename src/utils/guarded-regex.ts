import { MessageChannel, Worker, receiveMessageOnPort, type MessagePort } from "node:worker_threads";

export const REGEX_DEADLINE_MS = 2000;

const CODE = `
const { workerData: { port, flag } } = require("node:worker_threads");
const f = new Int32Array(flag);
port.on("message", ({ source, flags, strings, exec, cap }) => {
  let reply;
  try {
    const re = new RegExp(source, flags);
    if (exec) {
      const g = new RegExp(source, flags.includes("g") ? flags : flags + "g");
      let left = cap;
      reply = { out: strings.map((s) => {
        let n = 0;
        const kept = [];
        for (const m of s.matchAll(g)) {
          n++;
          if (left > 0) { left--; kept.push({ all: [...m], groups: m.groups ? { ...m.groups } : undefined }); }
        }
        return { n, kept };
      }) };
    } else {
      const out = new Uint8Array(strings.length);
      for (let i = 0; i < strings.length; i++) {
        re.lastIndex = 0;
        out[i] = re.test(strings[i]) ? 1 : 0;
      }
      reply = { out };
    }
  } catch (e) {
    reply = { error: String((e && e.message) || e) };
  }
  port.postMessage(reply);
  Atomics.store(f, 0, 1);
  Atomics.notify(f, 0);
});
`;

let worker: { w: Worker; port: MessagePort; flag: Int32Array } | undefined;

export interface Match { all: (string | undefined)[]; groups?: Record<string, string | undefined> }

export function regexAll(re: RegExp, strings: string[], exec: true, deadlineMs?: number, cap?: number): { n: number; kept: Match[] }[];
export function regexAll(re: RegExp, strings: string[], exec?: false, deadlineMs?: number): Uint8Array;
export function regexAll(re: RegExp, strings: string[], exec = false, deadlineMs = REGEX_DEADLINE_MS, cap = Infinity): { n: number; kept: Match[] }[] | Uint8Array {
  if (!strings.length) return exec ? [] : new Uint8Array(0);
  if (!worker) {
    const { port1, port2 } = new MessageChannel();
    const flag = new SharedArrayBuffer(4);
    const w = new Worker(CODE, { eval: true, workerData: { port: port2, flag }, transferList: [port2] });
    w.unref();
    port1.unref();
    worker = { w, port: port1, flag: new Int32Array(flag) };
  }
  const { w, port, flag } = worker;
  Atomics.store(flag, 0, 0);
  port.postMessage({ source: re.source, flags: re.flags, strings, exec, cap });
  if (Atomics.wait(flag, 0, 0, deadlineMs) === "timed-out") {
    void w.terminate();
    port.close();
    worker = undefined;
    throw new Error(`The regex /${re.source}/ ran past ${deadlineMs} ms on ${strings.length} line(s) and was stopped; simplify it (nested repeats such as (a+)+ can run for hours).`);
  }
  const reply = receiveMessageOnPort(port)?.message as { out?: { n: number; kept: Match[] }[] | Uint8Array; error?: string } | undefined;
  if (!reply?.out) throw new Error(reply?.error ?? "the regex worker gave no answer");
  return reply.out;
}

export function lineByLine(re: RegExp, lines: string[], until = Date.now() + REGEX_DEADLINE_MS): (i: number) => boolean {
  let all: Uint8Array | undefined;
  let one = false;
  const left = () => {
    const ms = until - Date.now();
    if (ms <= 0) throw new Error(`The regex /${re.source}/ ran out of its ${REGEX_DEADLINE_MS} ms for this part of the log and was stopped; simplify it.`);
    return ms;
  };
  return (i) => {
    if (!all && !one) {
      try {
        all = regexAll(re, lines, false, Math.ceil(left() / 2));
      } catch {
        one = true;
      }
    }
    return all ? all[i] === 1 : regexAll(re, [lines[i]], false, left())[0] === 1;
  };
}

export function guardedTest(re: RegExp): ((s: string) => boolean) & { prime(strings: string[]): void } {
  const seen = new Map<string, boolean>();
  const prime = (strings: string[]) => {
    const fresh = [...new Set(strings)].filter((s) => !seen.has(s));
    regexAll(re, fresh).forEach((hit, i) => seen.set(fresh[i], hit === 1));
  };
  return Object.assign((s: string) => {
    if (!seen.has(s)) prime([s]);
    return seen.get(s)!;
  }, { prime });
}
