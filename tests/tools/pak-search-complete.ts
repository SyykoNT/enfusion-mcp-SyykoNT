export type Outcome = { kind: "complete" } | { kind: "retry" } | { kind: "hard"; why: string };

const HEADER = /^pak_search_text in .+ \((\d+) of (\d+) layers, \d+\.\d MB searched; text \d+\.\d s: \d+ store, \d+ built, \d+ fresh; match \d+\.\d s\)$/;

export function classify(reply: { text: string; isError?: boolean }, expectedLayers: number): Outcome {
  const hard = (why: string): Outcome => ({ kind: "hard", why });
  if (reply.isError) return hard(`tool error: ${reply.text.split("\n")[0]}`);
  const t = reply.text;
  if (/^text failed for /m.test(t)) return hard("text failed line");
  if (/^pak_search_text failed: /m.test(t)) return hard("pak_search_text failed line");
  if (/^search stopped at /m.test(t)) return hard("match deadline hit");
  const m = HEADER.exec(t.split("\n", 1)[0]);
  if (!m) return hard("no layer count header");
  const r = Number(m[1]), n = Number(m[2]);
  if (!Number.isInteger(expectedLayers) || expectedLayers < 1) return hard("expected layer count is not a positive number");
  if (n !== expectedLayers) return hard(`header has ${n} layers, expected ${expectedLayers}`);
  if (r > n) return hard(`header has ${r} of ${n} layers`);
  const partial = /^partial: true$/m.test(t), building = /^still building: /m.test(t);
  if (r === n && !partial && !building) return { kind: "complete" };
  if (r < n && partial && building) return { kind: "retry" };
  return hard(`inconsistent reply: ${r} of ${n} layers, partial ${partial}, building ${building}`);
}

export class HardFailure extends Error {}

export async function untilComplete(call: () => Promise<{ text: string; isError?: boolean }>, expectedLayers: number, opts: { deadlineMs?: number; gapMs?: number } = {}) {
  const end = Date.now() + (opts.deadlineMs ?? 15 * 60_000);
  const replies: { text: string; isError?: boolean }[] = [];
  for (;;) {
    const r = await call();
    replies.push(r);
    if (Date.now() > end) throw new HardFailure("deadline passed before the reply came");
    const o = classify(r, expectedLayers);
    if (o.kind === "hard") throw new HardFailure(o.why);
    if (o.kind === "complete") return replies;
    if (Date.now() > end) throw new HardFailure("deadline passed while still building");
    await new Promise((res) => setTimeout(res, opts.gapMs ?? 200));
  }
}
