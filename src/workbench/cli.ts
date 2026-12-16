import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, win32 } from "node:path";
import type { Config } from "../config.js";
import { findWorkbenchExe, myGamesDir, protectedAddonOf } from "../utils/game-paths.js";
import { newestDir, processInfo } from "../utils/process.js";
import { STOCK_WORKBENCH_EXE } from "../utils/workbench-image.js";
import { forbiddenReason, forbiddenRoot, isContained, realPathOf } from "../utils/safe-path.js";
import { parsePakIndex, type PakDirEntry } from "../pak/reader.js";
import { resolveAddonTarget } from "../pak/stack.js";

export interface ScriptIssue {
  file: string;
  line: number;
  message: string;
  inAddon: boolean;
}

export interface WorkbenchRun {
  exitCode: number;
  timedOut: boolean;
  seconds: number;
  logDir: string | null;
  console: string;
  args: string[];
  newLogs: string[];
  savedCrashes?: string;
  dialog?: string;
  leakAssertEnded?: boolean;
}

export function workbenchProfileDir(config: Config): string {
  const candidates = [
    process.env.ENFUSION_WORKBENCH_PROFILE,
    resolve(config.projectPath, ".."),
    join(myGamesDir(), "ArmaReforgerWorkbench"),
  ].filter((d): d is string => !!d);
  return candidates.find((d) => existsSync(join(d, "logs"))) ?? resolve(config.projectPath, "..");
}

export interface CrashLogsFolder {
  dir?: string;
  refused?: { setting: string; root: string };
}

export const laneWorkbenchLogs = (config: Config): string => config.laneLogs?.root ?? join(workbenchProfileDir(config), "logs");

export function checkLaneLogRoot(logs: NonNullable<Config["laneLogs"]>): void {
  const root = resolve(logs.root);
  const chain = [root];
  while (dirname(chain[0]) !== chain[0]) chain.unshift(dirname(chain[0]));
  const refused = () => new Error(`Workbench logsDir is missing, unsafe or replaced: ${logs.root}`);
  for (const dir of chain) {
    const s = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
    if (!s?.isDirectory() || (dir === root && `${s.dev}:${s.ino}` !== logs.id)) throw refused();
  }
  if (realPathOf(root) !== (process.platform === "win32" ? root.toLowerCase() : root)) throw refused();
}

export function crashLogsFolder(config: Config): CrashLogsFolder {
  const setting = config.crashLogsDir;
  const root = setting ? forbiddenRoot(config, setting) : null;
  if (setting && !root) return { dir: setting };
  const dir = join(dirname(workbenchProfileDir(config)), "Workbench Crash Logs");
  return { dir: forbiddenRoot(config, dir) ? undefined : dir, ...(setting && root ? { refused: { setting, root } } : {}) };
}

export const crashLogsDir = (config: Config): string | undefined => crashLogsFolder(config).dir;

export const workbenchEnv = (): NodeJS.ProcessEnv => ({ ...process.env, SteamAppId: "1874910", SteamGameId: "1874910" });

function logFolders(logsDir: string): string[] | null {
  try {
    return readdirSync(logsDir).filter((n) => n.startsWith("logs_"));
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
  }
}

export async function runWorkbench(config: Config, args: string[], timeoutMs: number, addonsDirs?: string[], check?: { identify?: import("./client.js").WorkbenchClient["ownExe"]; nonce: string }): Promise<WorkbenchRun> {
  const identify = check?.identify;
  const lane = identify?.();
  if (lane?.why !== undefined) throw new Error(`this lane's Workbench exe could not be told (${lane.why}); nothing was started`);
  const exe = lane?.exe ?? findWorkbenchExe(config.workbenchPath);
  if (!exe) throw new Error(`Workbench not found under ${config.workbenchPath} (need Workbench/${STOCK_WORKBENCH_EXE})`);
  const logsDir = join(workbenchProfileDir(config), "logs");
  const savedCrashes = lane ? undefined : await (await import("../watchdog/wb-watch.js")).sweepForStart(config, logsDir);
  const { isAddonError, isScriptErrorWindow, LaunchWatchdogError, missingAddonStep, sharedLaunchLog, watchLaunch } = await import("../watchdog/launch.js");
  const start = Date.now();
  return new Promise((done, fail) => {
    if (lane && !statSync(config.gamePath, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`the game folder ${config.gamePath} is missing; nothing was started`);
    const cwd = lane || existsSync(config.gamePath) ? config.gamePath : dirname(exe);
    const dirs = addonsDirs?.length ? addonsDirs.join(",") : config.addonsDir;
    const fullArgs = [...args, ...(check ? ["-emcpRun", check.nonce] : []), ...(dirs ? ["-addonsDir", dirs] : [])];
    const before = logFolders(logsDir);
    const ownLog = sharedLaunchLog(logsDir, start, fullArgs);
    if (identify && identify().id !== lane?.id) throw new Error("this lane's Workbench exe changed before the start; nothing was started");
    const proc = spawn(exe, fullArgs, { cwd, windowsHide: true, stdio: "ignore", env: workbenchEnv() });
    const info = proc.pid === undefined ? undefined : processInfo(proc.pid) ?? processInfo(proc.pid);
    const watch = info && info.pid === proc.pid ? watchLaunch({ pid: info.pid, created: info.created, exe }, { headless: true, log: ownLog }) : undefined;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; proc.kill(); }, timeoutMs);
    const exited = new Promise<number | null>(resolveExit => {
      proc.once("close", resolveExit);
      proc.once("error", () => resolveExit(-1));
    });
    const finish = (code: number | null, dialog?: string, leakAssertEnded = false) => {
      clearTimeout(timer);
      const own = ownLog();
      const logDir = own ? dirname(own) : newestDir(logsDir, start - 5000);
      const consolePath = logDir ? join(logDir, "console.log") : "";
      const consoleText = consolePath && existsSync(consolePath) ? readFileSync(consolePath, "utf-8") : "";
      const missing = own && !dialog ? consoleText.split(/\r?\n/).find(isAddonError) : undefined;
      const problem = missing ? `${missing}\n${missingAddonStep(missing)}` : own && isScriptErrorWindow(dialog, consoleText) ? undefined : dialog;
      done({
        exitCode: code ?? -1,
        timedOut,
        seconds: Math.round((Date.now() - start) / 1000),
        logDir,
        console: consoleText,
        args: fullArgs,
        newLogs: before ? (logFolders(logsDir) ?? []).filter((n) => !before.includes(n)).map((n) => join(logsDir, n)) : [],
        ...(savedCrashes ? { savedCrashes } : {}),
        ...(problem ? { dialog: problem } : {}),
        ...(leakAssertEnded ? { leakAssertEnded } : {}),
      });
    };
    void (async () => {
      try {
        const code = await (watch?.race(exited) ?? exited);
        await watch?.finish();
        finish(code, timedOut ? watch?.openWindow() : undefined);
      } catch (e) {
        if (!(e instanceof LaunchWatchdogError)) throw e;
        timedOut = false;
        if (e.leakAssert) finish(-1, undefined, true);
        else finish(-1, e.message);
      } finally {
        clearTimeout(timer);
        watch?.stop();
      }
    })().catch(fail);
  });
}

export function parseScriptIssues(consoleText: string, addonDir: string | null, level: "E" | "W" = "E"): ScriptIssue[] {
  const seen = new Set<string>();
  const out: ScriptIssue[] = [];
  const re = new RegExp(`SCRIPT\\s+\\(${level}\\): @"([^"]+?),(\\d+)": (.+)$`, "gm");
  for (const m of consoleText.matchAll(re)) {
    const key = `${m[1]}:${m[2]}:${m[3]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      file: m[1],
      line: Number(m[2]),
      message: m[3].trim(),
      inAddon: !!addonDir && existsSync(join(addonDir, m[1])),
    });
  }
  return out;
}

export interface CompileResult {
  ok: boolean;
  run: WorkbenchRun;
  errors: ScriptIssue[];
  warnings: ScriptIssue[];
  unsure?: string;
}

export const compileRun = (config: Config, gprojPath: string, timeoutMs = 10 * 60_000, addonsDirs?: string[], check?: Parameters<typeof runWorkbench>[4]) =>
  runWorkbench(config, ["-gproj", gprojPath, "-wbSilent", "-noThrow"], timeoutMs, addonsDirs, check);

export async function compileAddon(config: Config, gprojPath: string, timeoutMs?: number, addonsDirs?: string[]): Promise<CompileResult> {
  const run = await compileRun(config, gprojPath, timeoutMs, addonsDirs);
  const addonDir = dirname(gprojPath);
  const errors = parseScriptIssues(run.console, addonDir, "E");
  const warnings = parseScriptIssues(run.console, addonDir, "W").filter((w) => w.inAddon);
  const unsure = run.leakAssertEnded && run.newLogs.length > 1
    ? `the result could not be established: ${run.newLogs.length} new log folders appeared during this run, so its own log is unknown`
    : undefined;
  const failed = !!unsure || run.timedOut || !!run.dialog || (run.exitCode !== 0 && !run.leakAssertEnded) || /Can't compile ".+" script module/.test(run.console) ||
    (!!run.leakAssertEnded && (!run.logDir || !run.newLogs.includes(run.logDir) || !/Compiling Game scripts took:/.test(run.console) || /^\S+\s+SCRIPT\s+\(E\)/m.test(run.console)));
  return { ok: !failed, run, errors, warnings, ...(unsure ? { unsure } : {}) };
}

export interface PackResult {
  ok: boolean;
  run: WorkbenchRun;
  outDir: string;
  files: string[];
  errors: string[];
}

export async function packAddon(config: Config, gprojPath: string, outDir: string, timeoutMs = 30 * 60_000, addonsDirs?: string[]): Promise<PackResult> {
  mkdirSync(outDir, { recursive: true });
  const run = await runWorkbench(
    config,
    ["-gproj", gprojPath, "-wbModule=ResourceManager", "-packAddon", "-packAddonDir", outDir, "-noThrow"],
    timeoutMs,
    addonsDirs
  );
  const files = existsSync(outDir) ? readdirSync(outDir) : [];
  const ok = !run.timedOut && !run.dialog && (run.exitCode === 0 || !!run.leakAssertEnded) && /Packaging project successful/.test(run.console) && files.includes("data.pak");
  const packLog = run.console.slice(Math.max(0, run.console.indexOf("Packaging project started")));
  const errors = [...packLog.matchAll(/^.*\(E\): (.+)$/gm)].map((m) => m[1].trim());
  return { ok, run, outDir, files, errors };
}

export function addonsDirsError(dirs: string[]): string | null {
  const checked = resolveAddonsDirs(dirs);
  return "error" in checked ? checked.error : null;
}

export function resolveAddonsDirs(dirs: string[]): { dirs: string[] } | { error: string } {
  const checked: string[] = [];
  for (const d of dirs) {
    const real = checkedAddonsDir(d);
    if (real === null) return { error: `addonsDirs must be existing absolute folders (not a drive root; on Windows with a drive letter, such as C:\\Mods) without quotes or commas: ${d}` };
    checked.push(real);
  }
  return { dirs: checked };
}

function checkedAddonsDir(d: string): string | null {
  if (d !== d.trim() || /[",\r\n*?<>|]/.test(d)) return null;
  const windows = process.platform === "win32";
  if (!(windows ? /^[A-Za-z]:[\\/][^:]*$/.test(d) : isAbsolute(d))) return null;
  if (windows && win32.resolve(d) === win32.parse(win32.resolve(d)).root) return null;
  if (windows && d.split(/[\\/]/).some((s) => /[. ]$/.test(s) && s !== "." && s !== "..")) return null;
  try {
    const real = realpathSync.native(d);
    const key = (p: string) => win32.normalize(p).replace(/\\$/, "").toLowerCase();
    if (windows && key(real) === key(realpathSync.native(`${d.slice(0, 2)}\\`))) return null;
    return dirname(real) !== real && statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

export function readGproj(gprojPath: string): { id: string; guid: string; title: string } {
  const t = readFileSync(gprojPath, "utf-8");
  const get = (k: string) => t.match(new RegExp(`^\\s*${k}\\s+"?([^"\\r\\n]+?)"?\\s*$`, "m"))?.[1] ?? "";
  return { id: get("ID"), guid: get("GUID"), title: get("TITLE") };
}

export function handlerFiles(addonDir: string): string[] {
  const rel = "Scripts/WorkbenchGame/EnfusionMCP";
  const dir = join(addonDir, rel);
  const files = existsSync(dir)
    ? readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => relative(addonDir, join(e.parentPath, e.name)).replace(/\\/g, "/"))
    : [];
  if (existsSync(`${dir}.meta`)) files.push(`${rel}.meta`);
  return files;
}

export function checkPackOutput(config: Config, addonDir: string, guid: string, outDir: string, cleanOutput = false, addonsDirs: string[] = []): string | null {
  const root = forbiddenRoot(config, outDir);
  if (root) return `outputPath ${forbiddenReason(outDir, root, " (Workshop cache / install)")}. Choose a folder outside it.`;
  const prot = protectedAddonOf(config, join(outDir, "data.pak"));
  if (prot) return `outputPath is inside the protected addon ${prot} (ENFUSION_PROTECTED_ADDONS). Choose a folder outside it.`;
  const out = realPathOf(outDir);
  if (isContained(realPathOf(addonDir), out)) return "outputPath is inside the addon itself; BI: do not pack or publish into the addon folder.";
  const listed = [config.projectPath, ...(config.addonsDir ?? "").split(","), ...addonsDirs].map((d) => d.trim()).filter(Boolean);
  const inAddons = listed.find((d) => isContained(realPathOf(d), out));
  if (inAddons) return `outputPath is inside an addons dir (${inAddons}); Workbench and servers would see a second addon with GUID ${guid}.`;
  if (!existsSync(outDir)) return null;

  const names = readdirSync(outDir);
  for (const g of names.filter((n) => n.endsWith(".gproj"))) {
    const other = readGproj(join(outDir, g));
    if (other.guid && other.guid.toUpperCase() !== guid.toUpperCase()) return `outputPath holds a pack of another addon (${other.id} ${other.guid}).`;
  }
  const stray = names.filter((n) => n !== "data.pak" && n !== "resourceDatabase.rdb" && !n.endsWith(".gproj"));
  if (stray.length && !cleanOutput) return `outputPath has other files: ${stray.join(", ")}. Pass cleanOutput=true to pack anyway (nothing is deleted).`;
  return null;
}

export interface PakSummary {
  entries: number;
  bytes: number;
  byTopFolder: Record<string, number>;
  largest: [string, number][];
  handlerEntries: number;
}

export function pakSummary(pakPath: string): PakSummary {
  const s: PakSummary = { entries: 0, bytes: 0, byTopFolder: {}, largest: [], handlerEntries: 0 };
  const files: [string, number][] = [];
  const walk = (dir: PakDirEntry, prefix: string) => {
    for (const e of dir.children.values()) {
      const path = prefix + e.name;
      if (e.kind === "dir") { walk(e, `${path}/`); continue; }
      s.entries++;
      s.bytes += e.decompressedLen;
      const top = path.includes("/") ? path.slice(0, path.indexOf("/")) : "(root)";
      s.byTopFolder[top] = (s.byTopFolder[top] ?? 0) + 1;
      if (/(^|\/)WorkbenchGame\/EnfusionMCP\//i.test(path)) s.handlerEntries++;
      files.push([path, e.decompressedLen]);
    }
  };
  walk(parsePakIndex(pakPath).root, "");
  s.largest = files.sort((a, b) => b[1] - a[1]).slice(0, 10);
  return s;
}

export const ownRun = (config: Config, dirs?: string[]): Config => ({
  ...config, launchedGproj: undefined, launchedAddonsDirs: undefined, addonsDir: dirs?.length ? dirs.join(",") : config.addonsDir,
});

export function defaultAddon(config: Config): string | undefined {
  const opened = config.launchedGproj;
  return opened && basename(dirname(opened)) === config.defaultMod ? opened : config.defaultMod;
}

export function resolveGproj(config: Config, addonName?: string, gprojPath?: string): string | null {
  const target = gprojPath === undefined ? addonName : resolve(gprojPath);
  if (!target || gprojPath === "") return null;
  try {
    return resolveAddonTarget(config, target).gproj;
  } catch {
    return null;
  }
}
