import type { WorkbenchClient } from "./client.js";
import { modeRefusal } from "./status.js";

export const BASE_GAME = "58D0FB3206B6F859";

export interface LaunchCause {
  label: string;
  next: string;
}

const cause = (label: string, next: string): LaunchCause => ({ label, next });
const AGAIN = "then call wb_launch again";
const RULES: [RegExp, LaunchCause][] = [
  [/\bSteam\b.*(?:not running|platform)/i, cause("Steam not running", `Start Steam in this Windows session (steam.exe -silent) and wait until it is signed in, ${AGAIN}.`)],
  [/NET API values missing/, cause("NET API values missing",
    `Start this Workbench once by hand, turn on Net API in File > Options > General, set its port to this MCP's port, close it, ${AGAIN}.`)],
  [/NET API port mismatch/, cause("registry port differs",
    `Set the Net API port in Workbench (File > Options > General) to this MCP's port, or set ENFUSION_WORKBENCH_PORT to the port Workbench uses, ${AGAIN}.`)],
  [/NET API off/, cause("NET API off", `Turn on Net API in Workbench (File > Options > General > Net API) and close Workbench, ${AGAIN}.`)],
  [new RegExp(`Game Addon '[0-9A-F]{16}' not found|Addon '${BASE_GAME}' not found|Game addon not found`, "i"), cause("game addon not found",
    `Add the game's own addons folder (<game install>\\addons) to addonsDirs, or leave addonsDirs out, ${AGAIN}.`)],
  [/Addon '[0-9A-F]{16}' not found|dependency '[0-9A-F]{16}' can't be added/i, cause("addon not found",
    `Add the folder that holds the named addon to addonsDirs (or ENFUSION_ADDONS_DIR), ${AGAIN}.`)],
  [/the scripts do not compile/, cause("scripts do not compile",
    `Fix the compile errors named in this reply, close this Workbench with wb_close, ${AGAIN}.`)],
  [/handler compile error|handlers (?:are )?not loaded/i, cause("handler compile error",
    `Fix the first compile error named in this reply (script_check lists them), ${AGAIN}.`)],
  [/^Launch window "|has a dialog open|a dialog blocks Workbench/m, cause("modal dialog",
    `Read the dialog named in this reply; if Workbench still shows it, answer it there (wb_watch answer where its rules allow), else fix what it names, ${AGAIN}.`)],
  [/still loading/i, cause("still loading",
    "Workbench was left starting. Call wb_launch again with the same arguments to wait for it, or wb_state to check it.")],
  [/No answer: exited|exited .*before|started, then ended|Spawned, exited/i, cause("process ended",
    `Read the exit code, crash reason and log lines in this reply, fix what they name, ${AGAIN}.`)],
  [/^\**Refused\b|^Refused: |Not starting Workbench|Nothing was written or started|addonsDirs must be/m, cause("refused before start",
    `Nothing was started. Do what the refusal says, ${AGAIN}.`)],
];
const UNCONFIRMED = cause("run not confirmed", "Check what runs on the port with wb_diagnose before calling wb_launch again; nothing was closed.");

export const causeOf = (text: string): LaunchCause => RULES.find(([re]) => re.test(text))?.[1] ?? UNCONFIRMED;

type Reply = { isError?: boolean; content: { type: "text"; text: string }[] };
export function withCause<R extends Reply>(reply: R): R {
  if (!reply.isError || !reply.content[0]) return reply;
  const [first, ...rest] = reply.content;
  const c = causeOf(first.text);
  const cut = first.text.indexOf("\n");
  const line = `Cause: ${c.label}. Next step: ${c.next}`;
  const text = cut < 0 ? `${first.text}\n\n${line}` : `${first.text.slice(0, cut)}\n\n${line}\n\n${first.text.slice(cut).replace(/^\n+/, "")}`;
  return { ...reply, content: [{ ...first, text }, ...rest] };
}
export const ANSWER_MS = 80_000;
const KEEP_MS = 10 * 60_000;
type Kept = Map<string, { run: Promise<unknown>; args: string; settledAt?: number }>;
const owners = new WeakMap<object, Kept>();
const shared = {};
const keptFor = (owner: object): Kept => owners.get(owner) ?? (owners.set(owner, new Map()), owners.get(owner)!);
export const dropLate = (key: string, owner: object = shared) => void keptFor(owner).delete(key);
const fresh = (k?: { settledAt?: number }) => !!k && !(k.settledAt !== undefined && Date.now() - k.settledAt > KEEP_MS);
export const keptOther = (key: string, args: string, owner: object = shared) => { const k = keptFor(owner).get(key); return fresh(k) && k!.args !== args; };

export async function answerInTime<T>(key: string, start: () => Promise<T>, ms = ANSWER_MS, owner: object = shared, args = ""): Promise<T | undefined> {
  const late = keptFor(owner);
  const kept = late.get(key);
  late.delete(key);
  const run = fresh(kept) && kept!.args === args ? (kept!.run as Promise<T>) : start();
  let timer: NodeJS.Timeout | undefined;
  const cut = new Promise<Kept>((r) => (timer = setTimeout(r, ms, late)));
  try {
    const r = await Promise.race([run, cut]);
    if (r !== late) return r as T;
    const entry: { run: Promise<unknown>; args: string; settledAt?: number } = { run, args };
    run.then(() => (entry.settledAt = Date.now()), () => (entry.settledAt = Date.now()));
    late.set(key, entry);
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
const DIALOG_MS = 10_000;
export async function stillLoading(client: Pick<WorkbenchClient, "blockingDialog">): Promise<{ outcome: "not-ready"; note: string }> {
  const d = await Promise.race([client.blockingDialog(), new Promise<undefined>((r) => void setTimeout(r, DIALOG_MS))]);
  const head = `No answer within ${ANSWER_MS / 1000} s, before the client's request limit. The launch goes on in the background.`;
  return { outcome: "not-ready", note: d ? `${head}\n${d.text}` : `${head} Still loading: no dialog was found in it.` };
}
export async function readyRefusal(client: WorkbenchClient): Promise<string | undefined> {
  const mode = await client.probeMode();
  if (mode === "edit" || mode === "play" || mode === "no_world" || mode === "stale") return undefined;
  if (mode === "timeout") {
    return client.recentDialog ?? "Still loading: Workbench answered its ping but not the state read within 3 s; it may be loading the world. It was left running.";
  }
  return `${await modeRefusal(client, mode, "report Workbench ready")} It was left running.`;
}
