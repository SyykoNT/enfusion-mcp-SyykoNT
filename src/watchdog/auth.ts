import { appendFileSync, closeSync, constants, copyFileSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { Config } from "../config.js";
import { buildStack } from "../pak/stack.js";
import { gitFailure, gitOrNull } from "../release/git.js";
import { realPathOf } from "../utils/safe-path.js";
import { argValue, type ProcInfo } from "../utils/process.js";
import { canHoldCrashFolders, classifyCrashRoot, fileChunks, HeldError, holdCrashFolder, LinkRefused, type CrashRoot, type Held } from "../utils/held-files.js";
import { PROGRAM_METHODS, crashFiles, programCommand, type AuthDialog, type AuthLog, type CrashLog } from "./signals.js";

export interface LoadSet {
  find(path: string): { addon: string; source(): string | undefined } | undefined;
  clones: { name: string; root: string }[];
  looseRoots: string[];
}

export function loadSetOf(config: Config, cmd: string): LoadSet | undefined {
  const gproj = argValue(cmd, "-gproj");
  if (!gproj) return undefined;
  try {
    const addonsDir = argValue(cmd, "-addonsDir") || config.addonsDir || "";
    const { layers } = buildStack({ ...config, addonsDir }, gproj);
    const top = [...layers].reverse();
    return {
      find(path) {
        const p = path.replace(/\\/g, "/");
        const l = top.find((x) => x.exists(p));
        return l && { addon: l.id || l.title || basename(l.root), source: () => l.read(p)?.toString("utf-8") };
      },
      clones: layers
        .filter((l) => l.kind === "loose" && (l.exists("Tools/Validation/validate_mission.py") || basename(l.root).toLowerCase() === "coalition-lobby"))
        .map((l) => ({ name: basename(l.root), root: l.root })),
      looseRoots: layers.filter((l) => l.kind === "loose").map((l) => l.root),
    };
  } catch {
    return undefined;
  }
}

const GEAR_LIST = "Configs/Gearscripts/GearScriptsConfigList.json";

export function gitReport(clones: { name: string; root: string }[]): string {
  return clones
    .map(({ name, root }) => {
      try {
        const top = gitOrNull(root, ["rev-parse", "--show-toplevel"]);
        if (!top || realPathOf(top) !== realPathOf(root)) return `${name}: not a git clone of its own`;
        const changed = (gitOrNull(root, ["status", "--porcelain"]) ?? "").split("\n").filter(Boolean).length;
        const stat = (gitOrNull(root, ["diff", "--stat", "--", GEAR_LIST]) ?? "").trim().split("\n").pop()?.trim();
        return `${name}: ${changed} changed files, GearScriptsConfigList.json ${stat || "unchanged"}`;
      } catch (e) {
        const why = gitFailure(e);
        return `${name}: ${/^git not found/.test(why) ? "git not available" : "git failed"} (${why})`;
      }
    })
    .join("; ");
}

export function eddsChanged(roots: string[], now: number, windowMs = 300_000): number {
  let n = 0;
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== ".git") walk(p);
      } else if (/\.edds$/i.test(e.name)) {
        try {
          if (now - statSync(p).mtimeMs <= windowMs) n++;
        } catch {
        }
      }
    }
  };
  roots.forEach(walk);
  return n;
}

export function authDetails(set: LoadSet | undefined, parsed: AuthDialog | undefined, answered: boolean, now: number): Pick<AuthLog, "addon" | "command" | "git" | "edds"> {
  const found = parsed && set?.find(parsed.script);
  return {
    addon: found?.addon,
    command: parsed && PROGRAM_METHODS.includes(parsed.method) ? programCommand(found?.source() ?? "", parsed.line, parsed.method) : undefined,
    git: answered && set?.clones.length ? gitReport(set.clones) : undefined,
    edds: answered && set ? eddsChanged(set.looseRoots, now) : undefined,
  };
}

export function appendLockLine(lock: string | undefined, line: string): string | undefined {
  if (!lock) return undefined;
  try {
    appendFileSync(lock, `${line}\r\n`);
    return undefined;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

export async function copyCrashFiles(logDir: string | undefined, destRoot: string, stamp: string, pid: number, name = `${stamp}_${pid}`): Promise<Pick<CrashLog, "dir" | "copied" | "missing">> {
  if (!logDir) return { copied: [], missing: ["the log folder of this run was not found"] };
  let root: CrashRoot;
  try {
    root = classifyCrashRoot(destRoot);
  } catch (e) {
    return { copied: [], missing: [`the crash folder cannot be made (${message(e)})`] };
  }
  return copyCrashRun(logDir, root, name);
}

const message = (e: unknown) => e instanceof Error ? e.message : String(e);

async function checkedCopy(held: Held, source: string, name: string): Promise<number> {
  if (canHoldCrashFolders()) {
    const fd = openSync(source, "r");
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new HeldError(`${source} is not a regular file`);
      if (await held.createChunks(name, fileChunks(fd, st.size))) return st.size;
    } finally {
      closeSync(fd);
    }
  }
  const existing = await held.inspect(name);
  if (!existing) throw new HeldError(canHoldCrashFolders() ? `${name} is no longer there` : `${name} cannot be published exclusively without a held Windows folder`);
  return existing.size;
}

function outsideCopy(source: string, dest: string): number {
  if (!lstatSync(dest, { throwIfNoEntry: false })) {
    try {
      copyFileSync(source, dest, constants.COPYFILE_EXCL);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  const st = statSync(dest);
  if (!st.isFile()) throw new HeldError(`${dest} is not a regular file`);
  return st.size;
}

export async function copyCrashRun(logDir: string, root: CrashRoot, name: string, sweep = false): Promise<Pick<CrashLog, "dir" | "copied" | "missing">> {
  let dir = join(root.path, name);
  let names: string[];
  try {
    names = readdirSync(logDir);
  } catch (e) {
    return { dir, copied: [], missing: [`the log folder cannot be read (${e instanceof Error ? e.message : String(e)})`] };
  }
  const { copy, missing } = crashFiles(names);
  const copied: { name: string; size: number }[] = [];
  let parent: Held | undefined, held: Held | undefined, made: string | undefined;
  const outsideRun = () => {
    const run = classifyCrashRoot(dir);
    if (run.from) throw new HeldError(`refused: ${dir} leads into the MCP data folder`);
    return run.path;
  };
  try {
    if (root.from) {
      if (sweep && canHoldCrashFolders()) parent = await holdCrashFolder(root, root.path, true);
    } else if (sweep) {
      dir = outsideRun();
      if (dir !== join(root.path, name)) throw new HeldError(`${dir} is not the sweep run name that was selected`);
      mkdirSync(root.path, { recursive: true });
      if (canHoldCrashFolders()) parent = await holdCrashFolder(root, root.path).catch(() => undefined);
    }
    if (parent) {
      made = await parent.make(name);
      if (!made) throw new HeldError(`${dir} is already occupied`);
    }
    if (root.from) {
      held = await holdCrashFolder(root, dir, !parent, made && `${parent!.id},${made}`);
      if (!held) throw new HeldError(`${dir} is no longer there`);
    } else {
      dir = outsideRun();
      if (!parent) mkdirSync(dir, { recursive: !sweep });
    }
    for (const file of copy) {
      try {
        const source = join(logDir, file);
        const size = held ? await checkedCopy(held, source, file) : outsideCopy(source, join(dir, file));
        copied.push({ name: file, size });
      } catch (e) {
        missing.push(`${file} (${message(e)})`);
      }
    }
  } catch (e) {
    missing.push(`the crash folder cannot be made (${e instanceof LinkRefused ? "refused: " : ""}${message(e)})`);
  } finally {
    await held?.release();
    if (made && !copied.length) await parent!.remove(name, undefined, { id: made, kind: "folder" }).catch(() => {});
    await parent?.release();
  }
  return { dir, copied, missing };
}

export const NOT_SHOWN = "parent not shown to be the watched Workbench";

export async function endCrashReporters(
  pid: number,
  startTime: number | undefined,
  reporters: ProcInfo[],
  end: (reporter: ProcInfo) => Promise<string | undefined>,
  alive: (pid: number) => boolean,
  shown: boolean
): Promise<CrashLog["reporters"]> {
  const mine = reporters.filter((r) => r.ppid === pid && r.pid !== pid);
  if (!shown) return mine.map((r) => ({ pid: r.pid, ended: false, why: NOT_SHOWN }));
  if (startTime === undefined) return mine.map((r) => ({ pid: r.pid, ended: false, why: "start time unknown, left running" }));
  const out: CrashLog["reporters"] = [];
  for (const r of mine.filter((x) => x.created >= startTime)) {
    const why = await end(r);
    if (why !== undefined) out.push({ pid: r.pid, ended: false, why });
    else out.push(alive(r.pid) ? { pid: r.pid, ended: false, why: "still running after the end request" } : { pid: r.pid, ended: true });
  }
  return out;
}
