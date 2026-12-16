import { HELD_FILES } from "./held-files.js";
import { repeatedKey } from "../config.js";
import { readFileSync } from "node:fs";
import { win32 } from "node:path";

type Entry = { exe: string; netApiPort: number; identity?: string; logsDir?: string };
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const plainPath = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z]:\\/.test(value) &&
  value.slice(3).split("\\").every((part) => part && !/[. ]$|[<>:"/|?*~\x00-\x1f\x7f]/.test(part));

function parse(encoded: string): Record<string, Entry> {
  const json = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(encoded, "base64"));
  const value: unknown = JSON.parse(json);
  if (!object(value) || repeatedKey(json) !== undefined) throw new Error("Invalid or repeated lane entry.");
  let depth = 0, start = 0;
  for (const m of json.matchAll(/"(?:[^"\\]+|\\.)*"|[{}[\]]/g)) {
    if (m[0] === "{" || m[0] === "[") { if (++depth === 2) start = m.index; }
    else if ((m[0] === "}" || m[0] === "]") && --depth === 1 && repeatedKey(json.slice(start, m.index + 1)) !== undefined)
      throw new Error("Repeated field in a lane entry.");
  }
  for (const [name, item] of Object.entries(value)) {
    if (!/^W[1-9]$/.test(name) || !object(item)) throw new Error("Invalid lane entry.");
    const { exe, netApiPort, identity, logsDir } = item;
    if (!plainPath(exe) || !/^[A-Za-z0-9_][A-Za-z0-9_.()+ -]*\.exe$/i.test(win32.basename(exe)) ||
        !Number.isInteger(netApiPort) || (netApiPort as number) < 1 || (netApiPort as number) > 65535 ||
        (name !== "W1" && netApiPort === 5775) ||
        (identity !== undefined && (typeof identity !== "string" || !identity)) ||
        (logsDir !== undefined && (name === "W1" || !plainPath(logsDir) || /,/.test(logsDir))) ||
        Object.keys(item).some((field) => !["exe", "netApiPort", "identity", "logsDir"].includes(field)))
      throw new Error(`Invalid fields for ${name}.`);
  }
  checkConflicts(value as Record<string, Entry>);
  return value as Record<string, Entry>;
}

function checkConflicts(entries: Record<string, Entry>) {
  const values = Object.values(entries);
  if (new Set(values.map((e) => e.netApiPort)).size !== values.length ||
      new Set(values.map((e) => e.exe.toLowerCase())).size !== values.length)
    throw new Error("Duplicate lane port or executable path.");
}

if (process.argv[2] === "--merge") {
  try {
    const [original, update] = readFileSync(0, "ascii").trim().split(/\r?\n/);
    const entries = parse(original);
    const edits = Object.entries(parse(update));
    if (edits.length !== 1 || edits[0][0] === "W1") throw new Error("Expected one isolated lane entry.");
    const [[name, item]] = edits;
    entries[name] = { ...entries[name], ...item };
    checkConflicts(entries);
    process.stdout.write(Buffer.from(JSON.stringify(entries, null, 2), "utf8").toString("base64"));
  } catch {
    process.exitCode = 1;
  }
} else {
  const loader = HELD_FILES.split("\n[Console]::Out.WriteLine('ready')", 1)[0];
  if (loader === HELD_FILES) throw new Error("Could not isolate the held-file loader.");
  process.stdout.write(loader);
}
