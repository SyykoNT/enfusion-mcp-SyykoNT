import { droppedAsDuplicate, playersConnected } from "../tools/mission-server.js";
import { DEFAULT_FAIL_PATTERNS } from "../utils/logwatch.js";
import { parseLogTime, scriptErrorParser } from "../workbench/script-errors.js";

const CLOCK = /^\d\d:\d\d:\d\d\.\d{3}\s+/;
const ONLINE = /^\d\d:\d\d:\d\d\.\d{3}\s+DEFAULT\s+: Entered online game state\.$/;
const LISTEN = /^\d\d:\d\d:\d\d\.\d{3}\s+NETWORK\s+: Starting RPL server, listening on address \S+, fastValidation=(?:true|false)$/;
const COUNT = /^\d\d:\d\d:\d\d\.\d{3}\s+NETWORK\s+: Players connected: \d+ \/ \d+$/;
const CONNECTED = /^\d\d:\d\d:\d\d\.\d{3}\s+RPL\s+: Server event Connected \(identity=(0x[\da-f]+)\)$/i;
const PLAYER = /^\d\d:\d\d:\d\d\.\d{3}\s+NETWORK\s+: ### Updating player: .+, rplIdentity=(0x[\da-f]+), IdentityId=([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})$/i;
const KICK = /:\s*Kicked from game\. group=\d+ reason=\d+\b/;
const PROTOCOL = /RplConnection::ValidationError script protocol checksum does not match!/;
const SOURCE = /RplConnection::ValidationError remote script source code checksum does not match!/;
const NEVER_ADMITTED = /RPL\s+: Server event Disconnected \(identity=\S+, group=4, reason=3\)$/;
const SERVER_DUP = /Another connected player with the same identity found/;
const mountPath = (folder: string) => folder.replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();

function lines(text: string): string[] {
  return text.split("\n").slice(0, -1).map((line) => line.replace(/\r$/, ""));
}

export function mountMap(serverText: string): Map<string, string> {
  const mounts = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const line of lines(serverText)) {
    const match = /^\d\d:\d\d:\d\d\.\d{3}\s+ENGINE\s+: FileSystem: Adding relative directory '(.+)' to filesystem under name (\S+)$/.exec(line);
    if (!match) continue;
    const [, folder, id] = match;
    const key = id.toLowerCase();
    if (key === "logs" || key === "profile" || ambiguous.has(key)) continue;
    const previous = [...mounts.keys()].find((name) => name.toLowerCase() === key);
    if (previous && mountPath(mounts.get(previous)!) !== mountPath(folder)) {
      mounts.delete(previous);
      ambiguous.add(key);
    } else if (!previous) mounts.set(id, folder);
  }
  return mounts;
}

interface Exit {
  code?: number;
  signal?: string;
  at: number;
  beforeTeardown: boolean;
}

export function exitLine(exit: Exit): string {
  const result = [exit.code !== undefined && `code=${exit.code}`, exit.signal && `signal=${exit.signal}`].filter(Boolean).join(" ");
  return `exit${result ? ` ${result}` : ""} at ${exit.at} ${exit.beforeTeardown ? "before" : "during"} teardown`;
}

export interface ClientReceipt {
  joined: boolean;
  seconds?: number;
  attribution?: "attributed by sequence";
  attributionMode: "correlated" | "sequence";
  cursors?: { server: CursorRange; client: CursorRange };
  identityCorrelated?: "nonzero" | "zero" | "uncorrelated";
  kicks: string[];
  causes: string[];
  disconnect?: string;
}

type CursorRange = { start: number; end: number };

function identityCorrelation(window: readonly string[]): NonNullable<ClientReceipt["identityCorrelated"]> {
  const connected = window.map((line) => CONNECTED.exec(line)).filter((match) => match !== null);
  const players = window.map((line) => PLAYER.exec(line)).filter((match) => match !== null);
  if (connected.length !== 1 || players.length !== 1 || connected[0][1] !== players[0][1]) return "uncorrelated";
  return players[0][2] === "00000000-0000-0000-0000-000000000000" ? "zero" : "nonzero";
}

export function clientReceipt(o: {
  serverSinceCursor: string;
  clientText: string;
  clientLogMissing: boolean;
  expectedCount: number;
  othersInFlight: boolean;
  logReplaced?: boolean;
  logUnreadable?: boolean;
  connectionMismatch?: boolean;
  serverCursor?: CursorRange;
  clientCursor?: CursorRange;
  hold?: { serverText: string; clientText: string; exit?: Exit };
}): ClientReceipt {
  const { serverCursor, clientCursor } = o;
  const evidence = {
    attributionMode: "sequence" as const,
    ...(serverCursor && clientCursor && { cursors: {
      server: { start: serverCursor.start, end: serverCursor.end },
      client: { start: clientCursor.start, end: clientCursor.end },
    } }),
  };
  if (o.logReplaced || o.logUnreadable || o.clientLogMissing) {
    return { ...evidence, joined: false, kicks: [], causes: [o.logReplaced ? "log replaced" : o.logUnreadable ? "log unreadable" : "no client log"] };
  }
  const server = lines(o.serverSinceCursor);
  const client = lines(o.clientText);
  const holdClientKicks = lines(o.hold?.clientText ?? "").filter((line) => KICK.test(line));
  const kicks = [...client.filter((line) => KICK.test(line)), ...server.filter((line) => PROTOCOL.test(line) || SOURCE.test(line) || NEVER_ADMITTED.test(line) ||
    (!o.othersInFlight && SERVER_DUP.test(line)))];
  const duplicate = droppedAsDuplicate(client.join("\n"), o.othersInFlight ? "" : server.join("\n"));
  const causes: string[] = [];
  if (duplicate) causes.push("duplicate identity");
  if (server.some((line) => PROTOCOL.test(line))) causes.push("script protocol checksum mismatch (ENABLE_DIAG)");
  if (server.some((line) => SOURCE.test(line))) causes.push("script source checksum mismatch (ENABLE_DIAG)");
  const admissionIndex = server.findIndex((line) => COUNT.test(line) && playersConnected(line) === o.expectedCount);
  const admission = server[admissionIndex];
  if (server.some((line) => NEVER_ADMITTED.test(line))) causes.push("connected, never admitted");
  const online = client.find((line) => ONLINE.test(line));
  const joined = !!admission && !!online && o.expectedCount > 0 && !o.othersInFlight && !o.connectionMismatch && !duplicate && !kicks.length;
  if (!joined) causes.push("join unproven");
  const first = client.find((line) => CLOCK.test(line));
  const start = first && parseLogTime(undefined, first);
  const end = admission && typeof start === "number" ? parseLogTime(undefined, admission, start) : undefined;
  const droppedDuringHold = joined && lines(o.hold?.serverText ?? "").some((line) =>
    (COUNT.test(line) && playersConnected(line) < o.expectedCount) || /NETWORK\s+: Player disconnected: connectionID=\d+$/.test(line));
  const exited = o.hold?.exit;
  const disconnect = droppedDuringHold ? holdClientKicks.length ? "attributed: client kicked"
    : exited?.beforeTeardown ? `attributed: ${exitLine(exited)}` : "unattributed disconnect" : undefined;
  return {
    ...evidence,
    joined, kicks: [...kicks, ...holdClientKicks], causes,
    ...(joined && { attribution: "attributed by sequence" as const, identityCorrelated: identityCorrelation(server.slice(0, admissionIndex)) }),
    ...(joined && typeof start === "number" && end !== undefined && end >= start && { seconds: (end - start) / 1000 }),
    ...(disconnect && { disconnect }),
  };
}

type ErrorEvidence = { offset: number; frames: { file: string; line?: number; function?: string }[] };
export type ErrorSet = Record<string, { count: number; owners: string[]; occurrences: ErrorEvidence[] }>;
type Attribute = (files: readonly string[]) => readonly string[];
type Occurrence = ErrorEvidence & { signature: string; end: number };

function occurrences(text: string): Occurrence[] {
  const errors: Occurrence[] = [];
  const records = text.split("\n").slice(0, -1);
  let end = 0;
  for (let i = 0; i < records.length; i++) {
    const line = records[i].replace(/\r$/, "");
    const offset = end;
    end += Buffer.byteLength(records[i]) + 1;
    const fatal = DEFAULT_FAIL_PATTERNS.some((pattern) => pattern.test(line));
    const script = CLOCK.test(line) && /SCRIPT\s+\(E\):/.test(line);
    if (!fatal && !script) continue;
    const body = [line.replace(CLOCK, "")];
    const frames: ErrorEvidence["frames"] = [];
    const parser = scriptErrorParser({ attribute: (parsed) => {
      for (const { file, line, func } of parsed) frames.push({ file, line, function: func });
      return "unknown";
    } });
    parser.line(line);
    if (parser.hasOpenBlock()) {
      for (let j = i + 1; j < records.length && !CLOCK.test(records[j]); j++) {
        const next = records[j].replace(/\r$/, "");
        parser.line(next);
        if (!parser.hasOpenBlock()) break;
        body.push(next);
      }
    }
    if (parser.summary().groups.length || fatal) {
      const signature = body.join("\n").trimEnd();
      const file = /(?:^|["'])((?:Scripts[\\/])[^"'\r\n]+?\.c)(?=["':]|$)/i.exec(signature)?.[1];
      if (file && !frames.some((frame) => frame.file === file)) frames.push({ file });
      errors.push({ signature, frames, offset, end });
    }
  }
  return errors;
}

function summarize(errors: readonly Occurrence[], attribute?: Attribute): ErrorSet {
  const result = new Map<string, ErrorSet[string]>();
  for (const { signature, frames, offset } of errors) {
    const files = frames.map((frame) => frame.file);
    const names = new Set(files.length ? attribute?.(files) : ["no file"]);
    if (!names.size) names.add("unresolved");
    const entry = result.get(signature) ?? { count: 0, owners: [], occurrences: [] };
    entry.occurrences.push({ offset, frames });
    entry.count = entry.occurrences.length;
    entry.owners = [...new Set([...entry.owners, ...names])].sort();
    result.set(signature, entry);
  }
  return Object.fromEntries(result);
}

export function errorSet(text: string, attribute?: Attribute): ErrorSet {
  return summarize(occurrences(text), attribute);
}

export function rplErrors(text: string): { offset: number; line: string; kind: "invalidPrefab" | "other" }[] {
  const errors: ReturnType<typeof rplErrors> = [];
  let offset = 0;
  for (const record of text.split("\n").slice(0, -1)) {
    const line = record.replace(/\r$/, "");
    const match = /^\d\d:\d\d:\d\d\.\d{3}\s+RPL\s+\(E\):(.*)$/.exec(line);
    if (match) {
      const kind = /^ Attempting to insert an entity with invalid prefab resource GUID @"\{[\da-fA-F]{16}\}"\.$/.test(match[1])
        ? "invalidPrefab" : "other";
      errors.push({ offset, line, kind });
    }
    offset += Buffer.byteLength(record) + 1;
  }
  return errors;
}

export function selfCheck(serverText: string, tag: string): { passed: boolean; line?: string } {
  const prefix = `[${tag}_SELFCHECK] DONE`;
  const done = lines(serverText).reverse().find((line) => {
    const message = line.replace(/^\d\d:\d\d:\d\d\.\d{3}\s+SCRIPT\s+: /, "");
    return message !== line && (message === prefix || message.startsWith(`${prefix} `));
  });
  return done ? { passed: / DONE passed=\d+ failed=0$/.test(done), line: done } : { passed: false };
}

export interface ReferenceInputs {
  schemaVersion: number;
  world: string;
  header?: string;
  stack?: { name: string; hash: string };
  defines: readonly string[];
  exeVersions: Readonly<Record<string, string>>;
  clients: number;
  holdSec: number;
}

export interface ProductionReference extends ReferenceInputs {
  verdict: Verdict["status"];
  testAddon?: unknown;
  teardownProved: boolean;
  errors: ErrorSet;
}

export function referenceCheck(reference: ProductionReference, current: ReferenceInputs): string[] {
  const fields = (["schemaVersion", "world", "header", "clients", "holdSec"] as const).filter((key) => reference[key] !== current[key]).map(String);
  if (reference.verdict !== "PASS" && reference.verdict !== "BASELINE") fields.push("verdict");
  if (reference.testAddon !== undefined) fields.push("testAddon");
  if (reference.teardownProved !== true) fields.push("teardown");
  if (reference.stack?.name !== current.stack?.name) fields.push("stack.name");
  if (reference.stack?.hash !== current.stack?.hash) fields.push("stack.hash");
  if (!Array.isArray(reference.defines) || JSON.stringify([...new Set(reference.defines)].sort()) !== JSON.stringify([...new Set(current.defines)].sort())) fields.push("defines");
  if (!reference.exeVersions || !Object.entries(current.exeVersions).every(([key, value]) => reference.exeVersions[key] === value) ||
      Object.keys(reference.exeVersions).length !== Object.keys(current.exeVersions).length) fields.push("exeVersions");
  if (!reference.errors || Array.isArray(reference.errors) || typeof reference.errors !== "object" ||
      Object.values(reference.errors).some((e) => !e || !Number.isSafeInteger(e.count) || e.count < 1 ||
        !Array.isArray(e.owners) || !e.owners.length || e.owners.some((owner) => typeof owner !== "string" || !owner))) fields.push("errors");
  return fields;
}

export interface Verdict {
  status: "PASS" | "BASELINE" | "FAIL";
  failures: string[];
  note?: string;
  errors: ErrorSet;
}

interface VerdictInput {
  serverText: string | undefined;
  hold?: { startOffset: number; endOffset: number };
  attribute?: Attribute;
}

function holdValid(hold: VerdictInput["hold"], size: number): hold is NonNullable<VerdictInput["hold"]> {
  return !!hold && Number.isSafeInteger(hold.startOffset) && Number.isSafeInteger(hold.endOffset) &&
    hold.startOffset >= 0 && hold.endOffset >= hold.startOffset && hold.endOffset <= size;
}

export function productionVerdict(o: VerdictInput & { reference?: ProductionReference; current?: ReferenceInputs }): Verdict {
  if (o.serverText === undefined) return { status: "FAIL", failures: ["log unreadable"], errors: {} };
  const failures: string[] = [];
  const logLines = lines(o.serverText);
  if (!logLines.some((line) => ONLINE.test(line))) failures.push("online line missing");
  if (!logLines.some((line) => LISTEN.test(line))) failures.push("listen line missing");
  const all = occurrences(o.serverText);
  let errors = summarize(all, o.attribute);
  const hold = o.hold;
  if (!holdValid(hold, Buffer.byteLength(o.serverText))) failures.push("hold bounds unproven");
  else {
    const inHold = ({ end }: Occurrence) => end > hold.startOffset && end <= hold.endOffset;
    const during = summarize(all.filter(inHold), o.attribute);
    if (Object.keys(during).length) failures.push(...Object.keys(during).map((signature) => `not silent during hold: ${signature} (+${during[signature].count})`));
    errors = summarize(all.filter((error) => !inHold(error)), o.attribute);
  }
  if (o.reference !== undefined) {
    const mismatched = o.reference && o.current ? referenceCheck(o.reference, o.current) : ["reference inputs"];
    if (mismatched.length) failures.push(`incompatible reference: ${mismatched.join(", ")}`);
    else {
      const expected = o.reference.errors;
      for (const signature of new Set([...Object.keys(expected), ...Object.keys(errors)])) {
        const before = Object.hasOwn(expected, signature) ? expected[signature] : undefined;
        const now = Object.hasOwn(errors, signature) ? errors[signature] : undefined;
        if (!before || !now) failures.push(`signature ${before ? "missing" : "added"}: ${signature}`);
        else {
          if (before.count !== now.count) failures.push(`count differs (${before.count} vs ${now.count}): ${signature}`);
          if (JSON.stringify([...new Set(before.owners)].sort()) !== JSON.stringify(now.owners)) failures.push(`owners differ: ${signature}`);
        }
      }
    }
  }
  if (failures.length) return { status: "FAIL", failures, errors };
  return o.reference ? { status: "PASS", failures, errors }
    : { status: "BASELINE", failures, errors, note: "baseline captured, equality not checked" };
}

export function testVerdict(o: VerdictInput & { tag: string; mounts: ReadonlyMap<string, string>; expectedTestMount: { id: string; folder: string } }): Verdict {
  if (o.serverText === undefined) return { status: "FAIL", failures: ["log unreadable"], errors: {} };
  const failures: string[] = [];
  const bytes = Buffer.from(o.serverText);
  const hold = o.hold;
  const valid = holdValid(hold, bytes.length);
  if (!valid) failures.push("hold bounds unproven");
  const text = valid ? bytes.subarray(0, hold.endOffset).toString("utf8") : "";
  const { id, folder } = o.expectedTestMount;
  const expected = mountPath(folder);
  const mountedAs = (map: ReadonlyMap<string, string>) => [...map].find(([name]) => name.toLowerCase() === id.toLowerCase())?.[1];
  if (![mountedAs(o.mounts), mountedAs(mountMap(text))].every((path) => path && mountPath(path) === expected)) {
    failures.push(`test mount missing or wrong folder: ${id}`);
  }
  if (!selfCheck(text, o.tag).passed) failures.push("self-check DONE missing or failed");
  if (!lines(text).some((line) => LISTEN.test(line))) failures.push("listen line missing");
  return { status: failures.length ? "FAIL" : "PASS", failures, errors: errorSet(o.serverText, o.attribute) };
}

export function missionReport(_text: string): { text: string; verified: false } {
  return { text: "not present in this log", verified: false };
}
