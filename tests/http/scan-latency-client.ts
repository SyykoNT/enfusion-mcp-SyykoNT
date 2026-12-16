import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { untilComplete } from "../tools/pak-search-complete.js";
import { hasClassRecord } from "./probe-check.js";

type Reply = { text: string; isError?: boolean };
type Duration = { send: number; reply: number };
type Probe = Duration & { issue?: string; inWindow: boolean };
export interface Plan {
  port: number;
  token: string;
  a: { args: Record<string, unknown>; completeLayers: number };
  deadlineMs: number;
  probe: { args: Record<string, unknown>; expect: string };
  gapMs?: number;
}

export async function measure(plan: Pick<Plan, "deadlineMs" | "gapMs" | "a" | "probe">, heavyCall: () => Promise<Reply>, probeCall: () => Promise<Reply>) {
  const requests: Duration[] = [];
  const probes: Probe[] = [];
  const start = performance.now();
  const now = () => performance.now() - start;
  let ended = false, hard: string | null = null, aReply = "";
  const heavy = untilComplete(async () => {
    const send = now();
    try {
      return await heavyCall();
    } finally {
      requests.push({ send, reply: now() });
    }
  }, plan.a.completeLayers, { deadlineMs: plan.deadlineMs, gapMs: plan.gapMs ?? 50 })
    .then((replies) => { aReply = replies.at(-1)!.text; }, (err: unknown) => { hard = String(err); })
    .finally(() => { ended = true; });

  while (!ended) {
    const send = now();
    let issue: string | undefined;
    try {
      const reply = await probeCall();
      if (reply.isError) issue = "tool error";
      else if (!hasClassRecord(reply.text, plan.probe.expect)) issue = "wrong class";
    } catch (e) {
      issue = String(e);
    }
    const reply = now();
    if (reply - send >= 1000) issue ??= "probe took at least 1 s";
    probes.push({ send, reply, issue, inWindow: false });
    if (!ended) await new Promise((r) => setTimeout(r, 3));
  }
  await heavy;
  for (const p of probes) p.inWindow = requests.some((r) => p.send >= r.send && p.reply <= r.reply);
  const counted = probes.filter((p) => p.inWindow);
  if (!hard) {
    const bad = counted.find((p) => p.issue);
    if (bad) hard = `bad in-window probe: ${bad.issue}`;
    else if (counted.length < 20) hard = `fewer than 20 in-window probes: ${counted.length}`;
  }
  return { requests, probes, aReply, hard };
}

export async function run(plan: Plan) {
  const a = new Client({ name: "scan", version: "0" }), b = new Client({ name: "probe", version: "0" });
  const connect = (c: Client) => c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${plan.port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${plan.token}` } },
  }));
  async function call(c: Client, name: string, args: Record<string, unknown>, signal?: AbortSignal) {
    const r = await c.callTool({ name, arguments: args }, undefined, { signal, timeout: plan.deadlineMs });
    if (!Array.isArray(r.content)) throw new Error(`no content from ${name}`);
    return { text: r.content.map((x) => x.type === "text" ? x.text : "").join("\n"), isError: !!r.isError };
  }
  try {
    await connect(a);
    await connect(b);
    const warm = await call(b, "api_search", plan.probe.args);
    if (warm.isError || !hasClassRecord(warm.text, plan.probe.expect)) throw new Error("warm probe did not return the expected class");
    const deadline = AbortSignal.timeout(plan.deadlineMs);
    return await measure(plan, () => call(a, "pak_search_text", plan.a.args, deadline), () => call(b, "api_search", plan.probe.args));
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = await run(JSON.parse(process.argv[2]));
  console.log(JSON.stringify(result));
  if (result.hard) process.exitCode = 1;
}
