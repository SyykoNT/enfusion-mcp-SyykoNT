import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readSync, type BigIntStats } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { checkLogEntries, checkProfileLaneMarker, plainLogTree, type Config } from "../config.js";
import { isLiftedLane } from "../utils/lane-acting.js";
import { canHoldCrashFolders, classifyCrashRoot, HeldError, hold, holdCrashFolder, type Held } from "../utils/held-files.js";
import { crashLogsDir } from "../workbench/cli.js";
import { engineMessage } from "../workbench/reload-log.js";
import { hasCrashEntry, isCrashDump } from "./crash-sweep.js";
import { crashFiles } from "./signals.js";
import { recordedLogRun } from "./wb-watch.js";

export const copySeam: {
  duringPin?: (dir: string) => void;
  afterPin?: (dir: string) => void;
  afterProof?: (dir: string) => void;
  beforeFirstWrite?: (dir: string) => void;
  afterFileWritten?: (name: string, dest: string) => void;
  beforeVerdict?: (dest: string) => void;
  copyChunk?: (name: string, chunk: Buffer) => Buffer;
} = {};

type Run = { pid: number; created: number };
type ResolveExe = () => string | undefined;
type Logs = NonNullable<Config["laneLogs"]>;
type File = Pick<BigIntStats, "dev" | "ino" | "size" | "mtimeNs" | "nlink">;
type Snapshot = { root: string; folder: string; files: Map<string, File> };
const id = (s: Pick<File, "dev" | "ino">) => `${s.dev}:${s.ino}`;
const meta = ({ dev, ino, size, mtimeNs, nlink }: BigIntStats): File => ({ dev, ino, size, mtimeNs, nlink });
const LOG_CAP = 64n * 1024n * 1024n;
const LOG_ROOT_MARKER = ".emcp-lane";
const CONSOLE = "console.log";
const CRASH = "crash.log";
const unreliable = () => new Error("log ownership or contents could not be verified");
const release = (held?: Held) => held?.release().catch(() => {});

function recordRun(config: Config, port: number, run: Run, logs: Logs, resolveExe: ResolveExe) {
  return recordedLogRun(logs, { ...run, port, lane: config.lane, ownerProfile: config.profile, exe: resolveExe() });
}

async function pin(logs: Logs, lane: string | undefined, dir: string) {
  const folder = await hold(dir);
  if (!folder) throw unreliable();
  let root: Held | undefined;
  const close = async () => { await release(root); await release(folder); };
  try {
    root = await hold(logs.root);
    if (!root) throw unreliable();
    let folderId = "";
    for (let p = dir; ; p = dirname(p)) {
      const s = lstatSync(p, { bigint: true });
      if (!s.isDirectory() || (p === logs.root && id(s) !== logs.id)) throw unreliable();
      if (p === dir) folderId = id(s);
      if (dirname(p) === p) break;
    }
    await root.guard(LOG_ROOT_MARKER);
    await checkProfileLaneMarker(logs.root, lane, root);
    await folder.guard(CONSOLE);
    copySeam.duringPin?.(dir);
    plainLogTree(dir, join(logs.root, LOG_ROOT_MARKER));
    const entries = new Map<string, File>();
    checkLogEntries(dir, undefined, { profile: true, entry: (name, stat) => entries.set(name, meta(stat)) });
    const files = new Map(crashFiles([...entries.keys()].sort()).copy.map(name => [name, entries.get(name)!]));
    if ([CONSOLE, CRASH].some(log => [...entries.keys()].filter(name => name.toLowerCase() === log).length > 1)) throw unreliable();
    const snapshot: Snapshot = { root: logs.id, folder: folderId, files };
    return { snapshot, close };
  } catch (e) {
    await close();
    throw e;
  }
}

function withFile<T>(dir: string, name: string, file: File, read: (fd: number) => T): T;
function withFile<T>(dir: string, name: string, file: File, read: (fd: number) => Promise<T>): Promise<T>;
function withFile<T>(dir: string, name: string, file: File, read: (fd: number) => T | Promise<T>): T | Promise<T> {
  const fd = openSync(join(dir, name), "r");
  let pending = false;
  try {
    checkFile(fd, file);
    const result = read(fd);
    if (result instanceof Promise) {
      pending = true;
      return result.finally(() => closeSync(fd));
    }
    return result;
  } finally {
    if (!pending) closeSync(fd);
  }
}

function checkFile(fd: number, file: File) {
  const s = fstatSync(fd, { bigint: true });
  if (!s.isFile() || s.nlink !== 1n || !isDeepStrictEqual(file, meta(s))) throw unreliable();
}

function* chunks(fd: number, file: File): Iterable<Buffer> {
  if (file.size > BigInt(Number.MAX_SAFE_INTEGER)) throw unreliable();
  const size = Number(file.size);
  for (let pos = 0; pos < size;) {
    const chunk = Buffer.allocUnsafe(Math.min(256 * 1024, size - pos));
    const n = readSync(fd, chunk, 0, chunk.length, pos);
    if (!n) throw unreliable();
    pos += n;
    yield chunk.subarray(0, n);
  }
  if (readSync(fd, Buffer.alloc(1), 0, 1, size)) throw unreliable();
  checkFile(fd, file);
}

function readLog(dir: string, name: string, file: File) {
  if (file.size > LOG_CAP) throw unreliable();
  const data = withFile(dir, name, file, fd => Buffer.concat([...chunks(fd, file)]));
  return { text: data.toString("utf8"), sha: createHash("sha256").update(data).digest("hex") };
}

function nonceMatches(text: string, nonce: string): boolean {
  const lines = text.split(/\r?\n/);
  let found = false;
  for (const [i, line] of lines.entries()) {
    const msg = engineMessage(line);
    if (!msg?.startsWith("CLI Params:")) continue;
    const [flag, value] = msg.slice("CLI Params:".length).trim().split(/\s+/).slice(-2);
    if (found || i === lines.length - 1 || flag !== "-emcpRun" || value !== nonce) return false;
    found = true;
  }
  return found;
}

async function prove(config: Config, port: number, run: Run, logs: Logs, resolveExe: ResolveExe) {
  const saved = recordRun(config, port, run, logs, resolveExe);
  if (!saved) throw unreliable();
  const pinned = await pin(logs, config.lane, saved.dir);
  try {
    copySeam.afterPin?.(saved.dir);
    const console = [...pinned.snapshot.files].find(([name]) => name.toLowerCase() === CONSOLE);
    if (!console) throw unreliable();
    const proof = readLog(saved.dir, ...console);
    if (!nonceMatches(proof.text, saved.record.runNonce!)) throw unreliable();
    copySeam.afterProof?.(saved.dir);
    return { ...pinned, saved, proofSha: proof.sha };
  } catch (e) {
    await pinned.close();
    throw e;
  }
}

const unavailable = "the previous run's crash logs could not be saved; nothing of it was copied";
const incomplete = "an earlier copy of the previous run's crash logs is incomplete; nothing of it was copied now";
const unconfirmed = "the previous run's crash logs could not all be saved, and what was saved could not be confirmed";
const unsure = (e: unknown) => e instanceof HeldError && e.unsure;
const exists = (p: string) => !!lstatSync(p, { throwIfNoEntry: false });
type Verdict = { note?: string; effects?: string[]; stop?: boolean; unproven?: boolean; verified?: boolean };

export async function copyProfileCrash(config: Config, port: number, run: Run, resolveExe: ResolveExe): Promise<Verdict> {
  const logs = config.laneLogs;
  if (config.profile === undefined || !isLiftedLane(config) || !logs) return { unproven: true };
  let proof: Awaited<ReturnType<typeof prove>>;
  try { proof = await prove(config, port, run, logs, resolveExe); }
  catch { return { unproven: true }; }
  const { saved, snapshot, proofSha } = proof;
  const files = snapshot.files;
  let parent: Held | undefined, dest: Held | undefined;
  let rootEffect = "", folderEffect = "", verified = 0;
  let uncertain: "staging" | "publication" | undefined;
  const stop = (note: string): Verdict => ({
    stop: true, note, effects: [rootEffect, folderEffect, verified ? `${verified} files verified` : "", uncertain === "publication" ? "some files may have been saved" : ""].filter(Boolean),
  });
  const partial = () => stop(`the previous run's crash logs were only partly saved: ${verified} files verified`);

  try {
    let classifySha: string | undefined;
    let crash = [...files.keys()].some(n => /\.mdmp$/i.test(n) && isCrashDump(n));
    const crashLog = [...files].find(([name]) => name.toLowerCase() === CRASH);
    if (crashLog) {
      try {
        const log = readLog(saved.dir, ...crashLog);
        classifySha = log.sha;
        crash ||= hasCrashEntry(log.text);
      } catch {
        return stop("the previous run's crash data could not be checked; nothing of it was copied");
      }
    }
    if (!crash) return {};

    const fresh = async () => {
      const now = recordRun(config, port, run, logs, resolveExe);
      if (!now || !isDeepStrictEqual(saved, now)) throw unreliable();
      const next = await pin(logs, config.lane, saved.dir);
      try {
        if (!isDeepStrictEqual(snapshot, next.snapshot)) throw unreliable();
      } finally { await next.close(); }
    };
    const compareProof = (name: string, sha: string) => {
      const lower = name.toLowerCase();
      if (lower === CONSOLE && sha !== proofSha || lower === CRASH && sha !== classifySha) throw unreliable();
    };
    const sourceSha = (name: string, file: File) => withFile(saved.dir, name, file, fd => {
      const hash = createHash("sha256");
      for (const chunk of chunks(fd, file)) hash.update(chunk);
      const sha = hash.digest("hex");
      compareProof(name, sha);
      return sha;
    });
    const name = `run_${createHash("sha256").update(`${run.pid}:${run.created}:${saved.record.runNonce}`).digest("hex").slice(0, 32)}`;
    let path: string, create: boolean;
    let root: ReturnType<typeof classifyCrashRoot>;
    try {
      const configured = crashLogsDir(config);
      if (!configured || !canHoldCrashFolders()) return stop(unavailable);
      root = classifyCrashRoot(configured);
      if (!root.from) return stop(unavailable);
      path = join(root.path, name);
      copySeam.beforeFirstWrite?.(saved.dir);
      await fresh();
      create = !exists(root.path);
    } catch { return stop(unavailable); }

    if (create) rootEffect = "the MCP crash folder may have been made";
    try { parent = await holdCrashFolder(root, root.path, create); }
    catch (e) { return unsure(e) && create ? stop(unconfirmed) : stop(unavailable); }
    if (!parent) return stop(unavailable);

    const hashes = new Map<string, string>();
    const compare = async (published?: Set<string>) => {
      let exact = false;
      try {
        exact = isDeepStrictEqual(new Set(readdirSync(path)), new Set(files.keys()));
      } catch {}
      let count = 0;
      for (const [file, expected] of files) {
        if (published && !published.has(file)) continue;
        try {
          const sha = sourceSha(file, expected);
          if (sha === hashes.get(file) && (await dest!.inspect(file, true))?.sha === sha) count++;
        } catch {}
      }
      return { count, complete: exact && count === files.size };
    };

    let already: boolean;
    try { already = exists(path); }
    catch { return partial(); }
    if (already) {
      try {
        dest = await holdCrashFolder(root, path, false, parent.id);
        if (!dest) return stop(incomplete);
        for (const [file, expected] of files) hashes.set(file, sourceSha(file, expected));
        if (!(await compare()).complete) return stop(incomplete);
        copySeam.beforeVerdict?.(path);
        await fresh();
        if (!(await compare()).complete) return stop(incomplete);
        return { note: "crash logs of the previous run were already saved in the MCP crash folder", verified: true, effects: rootEffect ? [rootEffect] : [] };
      } catch { return stop(incomplete); }
    }

    let made: string | undefined;
    try { made = await parent.make(name); }
    catch (e) {
      if (!unsure(e) && !(e instanceof HeldError && /could not be identified \(Windows error \d+\)$/.test(e.message))) return partial();
      folderEffect = "a crash folder of the previous run may have been made";
      return stop(unconfirmed);
    }
    if (!made) return stop(unavailable);
    folderEffect = "a crash folder of the previous run was made in the MCP crash folder";
    try { dest = await holdCrashFolder(root, path, false, `${parent.id},${made}`); }
    catch { return partial(); }
    if (!dest) return partial();

    const published = new Set<string>();
    let failed = false;
    for (const [file, expected] of files) {
      try {
        const wrote = await withFile(saved.dir, file, expected, fd => dest!.createChunks(file, (function* () {
          const hash = createHash("sha256");
          for (const data of chunks(fd, expected)) {
            const chunk = copySeam.copyChunk?.(file, data) ?? data;
            if (chunk.length !== data.length) throw unreliable();
            hash.update(chunk);
            yield chunk;
          }
          const sha = hash.digest("hex");
          compareProof(file, sha);
          hashes.set(file, sha);
        })()));
        if (!wrote) { failed = true; continue; }
        published.add(file);
        copySeam.afterFileWritten?.(file, path);
      } catch (e) {
        failed = true;
        if (unsure(e)) {
          uncertain = hashes.has(file) ? "publication" : "staging";
          break;
        }
      }
    }
    try {
      copySeam.beforeVerdict?.(path);
      await fresh();
      const result = await compare(published);
      verified = result.count;
      if (!failed && result.complete) {
        const note = `crash logs of the previous run were saved in the MCP crash folder (${verified} files)`;
        return { note, effects: [rootEffect, note].filter(Boolean), verified: true };
      }
    } catch {}
    return uncertain ? stop(unconfirmed) : partial();
  } catch {
    return partial();
  } finally {
    await release(dest);
    await release(parent);
    await proof.close();
  }
}
