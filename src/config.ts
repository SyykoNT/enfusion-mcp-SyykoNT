import { closeSync, existsSync, lstatSync, opendirSync, openSync, readFileSync, readSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import { resolve, dirname, join, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { logger } from "./utils/logger.js";
import { myGamesDir } from "./utils/game-paths.js";
import { forbiddenRoots, realSpellingOf } from "./utils/safe-path.js";
import { workbenchProfileDir } from "./workbench/cli.js";
import { resolveToolset, type Toolset } from "./toolsets.js";
import { hold, type Held } from "./utils/held-files.js";

export interface Config {
  workbenchPath: string;
  projectPath: string;
  gamePath: string;
  extractedPath?: string;
  dataDir: string;
  patternsDir: string;
  workbenchHost: string;
  workbenchPort: number;
  lane?: string;
  lockScript?: string;
  lockSession?: string;
  workbenchLaneExe?: string;
  workbenchLaneExes?: string[];
  laneNames?: string[];
  buildRecords: string[];
  integrationRef?: string;
  laneIdentity?: string;
  laneLogs?: { root: string; id: string; peers?: string[] };
  workbenchPortSource?: "env" | "lane" | "lane-default" | "config" | "wb-port" | "default";
  profile?: string;
  writeRoots?: string[];
  wbPortFile?: string;
  defaultMod?: string;
  launchedGproj?: string;
  launchedAddonsDirs?: string[];
  serverPath: string;
  steamcmdPath: string;
  serverProfilePath: string;
  clientProfilesRoot: string;
  packedPath: string;
  addonsDir?: string;
  protectedAddons?: string[];
  githubOwners?: string[];
  workshopPath?: string;
  logRoots?: string[];
  coalitionTools?: boolean;
  toolset?: Toolset;
  scriptAuth?: AuthMode;
  crashLogsDir?: string;
  autoWatch?: boolean;
}

export function parseAutoWatch(value: unknown): { on: boolean; invalid?: string } {
  if (value === undefined || value === null || value === "") return { on: true };
  const v = String(value).trim().toLowerCase();
  if (["on", "1", "true", "yes"].includes(v)) return { on: true };
  return ["off", "0", "false", "no"].includes(v) ? { on: false } : { on: false, invalid: String(value) };
}
let autoWatchWarned = false;

export type AuthMode = "rules" | "all" | "off";

export function parseAuthMode(value: unknown): { mode: AuthMode; invalid?: string } {
  if (value === undefined || value === null || value === "") return { mode: "rules" };
  const v = typeof value === "string" ? value.trim().toLowerCase() : "";
  return v === "rules" || v === "all" || v === "off" ? { mode: v } : { mode: "rules", invalid: String(value) };
}
let authWarned = false;

const DEFAULT_WORKBENCH_PATH =
  "C:\\Program Files (x86)\\Steam\\steamapps\\common\\Arma Reforger Tools";

export const MCP_HOME = join(homedir(), ".enfusion-mcp");

export const SERVER_DOWNLOAD_DIR = join(MCP_HOME, "server-downloads");

const STEAM_SERVER_PATH = resolve(DEFAULT_WORKBENCH_PATH, "..", "Arma Reforger Server");

const DEFAULTS: Config = {
  buildRecords: [],
  workbenchPath: DEFAULT_WORKBENCH_PATH,
  serverPath: existsSync(join(STEAM_SERVER_PATH, "ArmaReforgerServer.exe")) ? STEAM_SERVER_PATH : join(MCP_HOME, "server"),
  steamcmdPath: join(MCP_HOME, "steamcmd"),
  serverProfilePath: join(MCP_HOME, "server-profile"),
  clientProfilesRoot: join(MCP_HOME, "client-profiles"),
  packedPath: join(myGamesDir(), "ArmaReforgerWorkbench", "packed"),
  workshopPath: join(myGamesDir(), "ArmaReforger", "addons"),
  projectPath: join(myGamesDir(), "ArmaReforgerWorkbench", "addons"),
  gamePath: resolve(DEFAULT_WORKBENCH_PATH, "..", "Arma Reforger"),
  dataDir: resolve(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "data"
  ),
  patternsDir: resolve(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "data",
    "patterns"
  ),
  workbenchHost: "127.0.0.1",
  workbenchPort: 5775,
};

function loadJsonFile(path: string): Partial<Config> {
  try {
    if (!existsSync(path)) return {};
    const raw = readFileSync(path, "utf-8");
    return JSON.parse(raw) as Partial<Config>;
  } catch (e) {
    const detail = e instanceof SyntaxError
      ? "invalid JSON"
      : String(e);
    logger.warn(`Failed to load config from ${path}: ${detail}`);
  }
  return {};
}

const isPort = (n: unknown): n is number => Number.isInteger(n) && (n as number) > 0 && (n as number) < 65536;

function parseLane(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const lane = value.trim().toUpperCase();
  if (!/^W[1-9]$/.test(lane)) throw new Error(`ENFUSION_WORKBENCH_LANE "${value}" is not W1 to W9.`);
  return lane;
}

export function repeatedKey(json: string): string | undefined {
  const seen = new Set<string>();
  let depth = 0;
  let last = "";
  for (const [token] of json.matchAll(/"(?:[^"\\]+|\\.)*"|[{}[\]:]/g)) {
    if (token === "{" || token === "[") depth++;
    else if (token === "}" || token === "]") depth--;
    else if (token === ":" && depth === 1) {
      const key = JSON.parse(last) as string;
      if (seen.has(key)) return key;
      seen.add(key);
    }
    last = token;
  }
  return undefined;
}

type LaneEntry = { exe: string; netApiPort: number; identity?: string; logs?: Config["laneLogs"] };

const idOf = (s: { dev: bigint; ino: bigint }) => `${s.dev}:${s.ino}`;
const checkAttributes = `
$ErrorActionPreference='Stop'
$root=$env:EMCP_LOG_CHECK
if ([IO.DriveInfo]::new([IO.Path]::GetPathRoot($root)).DriveType -eq 'Network') { throw 'network drive' }
function plain($p) {
  $a=[IO.File]::GetAttributes($p)
  if ($a -band [IO.FileAttributes]::ReparsePoint) { throw "reparse point: $p" }
  return $a
}
for ($p=$root; $p; $p=[IO.Path]::GetDirectoryName($p)) { $null=plain $p }
if ($env:EMCP_LOG_MARKER) { $null=plain $env:EMCP_LOG_MARKER }
$pending=[Collections.Generic.Stack[string]]::new()
$pending.Push($root)
$count=0
while ($pending.Count) {
  foreach ($p in [IO.Directory]::EnumerateFileSystemEntries($pending.Pop())) {
    if (++$count -gt 20000) { throw 'more than 20000 entries' }
    if ((plain $p) -band [IO.FileAttributes]::Directory) { $pending.Push($p) }
  }
}`;
export function plainLogTree(root: string, marker = ""): void {
  execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", checkAttributes], {
    env: { ...process.env, EMCP_LOG_CHECK: root, EMCP_LOG_MARKER: marker }, windowsHide: true, stdio: ["ignore", "ignore", "pipe"], timeout: 30_000,
  });
}
function* parents(path: string) {
  for (;;) {
    yield path;
    const up = dirname(path);
    if (up === path) return;
    path = up;
  }
}

function overlaps(a: string, b: string): boolean {
  const chain = (p: string) => [...parents(realSpellingOf(p))].map((dir) => {
    const s = statSync(dir, { bigint: true, throwIfNoEntry: false });
    return s && idOf(s);
  });
  const left = chain(a), right = chain(b);
  return !!left[0] && right.includes(left[0]) || !!right[0] && left.includes(right[0]);
}

export function checkLaneLogs(config: Config, extra?: string[]): void;
export function checkLaneLogs(config: Config, extra: string[], options: { profile: true }): Promise<void>;
export function checkLaneLogs(config: Config, extra: string[] = [], options?: { profile: true }): void | Promise<void> {
  const logs = config.laneLogs;
  if (options?.profile) return logs ? checkProfileLaneLogs(config, logs, extra) : Promise.resolve();
  if (!logs) return;
  checkLaneLogRoot(config, logs, extra);
  checkLaneLogTree(logs.root);
  checkLogEntries(logs.root, config.lane);
}

function checkLaneLogRoot(config: Config, logs: NonNullable<Config["laneLogs"]>, extra: string[]): void {
  const { root } = logs;
  for (const p of parents(root)) {
    if (!lstatSync(p).isDirectory()) throw new Error(`not a plain directory: ${p}`);
  }
  if (idOf(lstatSync(root, { bigint: true })) !== logs.id) throw new Error(`logsDir was replaced: ${root}`);
  const protectedPaths = [...forbiddenRoots(config), workbenchProfileDir(config), dirname(config.workshopPath || join(myGamesDir(), "ArmaReforger", "addons")),
    config.projectPath, ...(config.addonsDir ?? "").split(","), ...(config.writeRoots ?? []), ...(logs.peers ?? []), ...extra];
  for (const path of protectedPaths.filter(Boolean)) {
    if (overlaps(root, path)) throw new Error(`logsDir overlaps ${path}`);
  }
}

function checkLaneLogTree(root: string): void {
  try { plainLogTree(root); } catch (e) { throw new Error(`logsDir attributes could not be validated: ${root}: ${String((e as { stderr?: Buffer }).stderr ?? e).trim()}`); }
}

async function checkProfileLaneLogs(config: Config, logs: NonNullable<Config["laneLogs"]>, extra: string[]): Promise<void> {
  const { root } = logs;
  const held = await hold(root);
  if (!held) throw new Error(`logsDir could not be held: ${root}`);
  try {
    checkLaneLogRoot(config, logs, extra);
    await held.guard(".emcp-lane");
    checkLaneLogTree(root);
    await checkProfileLaneMarker(root, config.lane, held);
    checkLogEntries(root, config.lane, { profile: true });
  } finally {
    await held.release();
  }
}

export async function checkProfileLaneMarker(root: string, lane: string | undefined, held: Held): Promise<void> {
  const s = lstatSync(join(root, ".emcp-lane"), { bigint: true });
  if (!s.isFile() || s.nlink !== 1n || s.size > 32n ||
      (await held.readMarker(idOf(s), Number(s.size))).toString("utf8").replace(/\r?\n$/, "") !== `${lane} logsDir`)
    throw new Error(`missing or wrong .emcp-lane marker in ${root}`);
}

export function checkLogEntries(root: string, lane?: string, options?: { profile: true; entry?: (name: string, stat: BigIntStats) => void }): void {
  let count = 0;
  if (lane && !options?.profile) {
    const marker = join(root, ".emcp-lane"), s = lstatSync(marker, { throwIfNoEntry: false });
    if (!s?.isFile() || s.nlink !== 1 || s.size > 32 || readFileSync(marker, "utf8").replace(/\r?\n$/, "") !== `${lane} logsDir`)
      throw new Error(`missing or wrong .emcp-lane marker in ${root}`);
  }
  const byte = Buffer.alloc(1);
  const walk = (dir: string, level: number) => {
    const h = opendirSync(dir);
    try {
      for (let e; (e = h.readSync());) {
        if (++count > 20_000) throw new Error("logsDir exceeds 20000 entries");
        const p = join(dir, e.name);
        const s = options?.profile ? lstatSync(p, { bigint: true }) : lstatSync(p);
        const single = s.nlink === 1 || s.nlink === 1n;
        if (level === 0 && e.name === ".emcp-lane" && s.isFile() && single) continue;
        if (s.isDirectory() && (level === 0 && /^logs_\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d$/.test(e.name) ||
            level === 1 && e.name === ".backend" || level === 2 && e.name === "logs")) walk(p, level + 1);
        else if (s.isFile() && single && (level === 1 || level === 3)) {
          const fd = openSync(p, "r");
          try {
            if (!options?.profile) readSync(fd, byte, 0, 1, 0);
            else if (dir === root) options.entry?.(e.name, s as BigIntStats);
          } finally { closeSync(fd); }
        } else throw new Error(`unexpected logsDir entry: ${p}`);
      }
    } finally { h.closeSync(); }
  };
  walk(root, lane ? 0 : 1);
}

export function readLaneEntry(file: string, lane: string, config: () => Config = () => DEFAULTS): { entry?: LaneEntry; exes: string[]; names: string[] } {
  const bad = (why: string) => new Error(`ENFUSION_LANES_FILE "${file}": ${why}`);
  let lanes: unknown;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(file));
    lanes = JSON.parse(text);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ERR_ENCODING_INVALID_ENCODED_DATA") throw bad("not valid UTF-8");
    throw bad(e instanceof SyntaxError ? `invalid JSON: ${e.message}` : `cannot be read: ${(e as Error).message}`);
  }
  if (typeof lanes !== "object" || lanes === null || Array.isArray(lanes)) throw bad("is not a JSON object keyed by lane name");
  const repeated = repeatedKey(text);
  if (repeated !== undefined) throw bad(`key ${JSON.stringify(repeated)} appears more than once`);
  const entries = new Map<string, LaneEntry>();
  let context: Config | undefined;
  for (const [key, value] of Object.entries(lanes)) {
    if (!/^W[1-9]$/.test(key)) throw bad(`key ${JSON.stringify(key)} is not a lane name from W1 to W9`);
    const { exe, netApiPort, identity } = (value ?? {}) as Record<string, unknown>;
    if (typeof exe !== "string" || !exe) throw bad(`${key} "exe" ${JSON.stringify(exe)} is not a non-empty string`);
    const name = win32.basename(exe);
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.()+ -]*\.exe$/i.test(name))
      throw bad(`${key} "exe" file name ${JSON.stringify(name)} must start with an ASCII letter, digit or _, then use letters, digits, space and _ . ( ) + -, and end in .exe`);
    if (!isPort(netApiPort)) throw bad(`${key} "netApiPort" ${JSON.stringify(netApiPort)} is not an integer from 1 to 65535`);
    if (identity !== undefined && (typeof identity !== "string" || !identity)) throw bad(`${key} "identity" ${JSON.stringify(identity)} is not a non-empty string`);
    const { profile, logsDir } = value as Record<string, unknown>;
    if (profile !== undefined) throw bad(`${key} does not support profile`);
    let logs: Config["laneLogs"];
    if (logsDir !== undefined) {
      if (key === "W1" || typeof logsDir !== "string" || !/^[a-z]:[\\/]/i.test(logsDir) ||
          /[",\x00-\x1f\x7f:*?<>|]/.test(logsDir.slice(2)) || logsDir.split(/[\\/]/).some(p => /[. ]$/.test(p))) throw bad(`${key} has an invalid logsDir`);
      try {
        const root = resolve(logsDir);
        logs = { root, id: idOf(lstatSync(root, { bigint: true })) };
        context ??= config();
        checkLaneLogs({ ...context, lane: key, laneLogs: logs }, [...entries.values()].flatMap(e => e.logs ? [e.logs.root] : []));
        if (!/^[a-z]:[\\/]/i.test(realpathSync.native(root))) throw new Error("not a local drive path");
      } catch (e) { throw bad(`${key} logsDir: ${(e as Error).message}`); }
    }
    entries.set(key, { exe, netApiPort, identity, ...(logs && { logs }) });
  }
  const entry = entries.get(lane);
  if (entry?.logs) entry.logs.peers = [...entries.values()].flatMap(e => e !== entry && e.logs ? [e.logs.root] : []);
  return { entry, exes: [...entries.values()].map((e) => e.exe), names: [...entries.keys()] };
}

function readWbPortFile(start: string): { port: number; file: string } | undefined {
  for (let dir = resolve(start); ; dir = dirname(dir)) {
    const file = join(dir, ".wb-port");
    try {
      const text = readFileSync(file, "utf-8").replace(/^﻿/, "").trim();
      const port = /^\d+$/.test(text) ? Number(text) : NaN;
      if (isPort(port)) return { port, file };
      logger.warn(`${file} does not hold a port from 1 to 65535; using the default port.`);
      return undefined;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "EISDIR") {
        logger.warn(`Cannot read ${file} (${code}); using the default port.`);
        return undefined;
      }
    }
    if (dirname(dir) === dir) return undefined;
  }
}

export function loadConfig(): Config {
  const toolset = resolveToolset();
  const config: Config & Record<string, unknown> = { ...DEFAULTS };
  config.workbenchPort = undefined as unknown as number;

  const localConfigPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "enfusion-mcp.config.json"
  );
  const local = loadJsonFile(localConfigPath);
  Object.assign(config, local);

  const homeConfigPath = resolve(homedir(), ".enfusion-mcp", "config.json");
  const home = loadJsonFile(homeConfigPath);
  Object.assign(config, home);
  delete config.toolset;
  delete config.ENFUSION_TOOLSET;
  delete config.ENFUSION_TOOLS;
  config.toolset = toolset;

  if (process.env.ENFUSION_WORKBENCH_PATH) {
    config.workbenchPath = process.env.ENFUSION_WORKBENCH_PATH;
  }
  if (process.env.ENFUSION_PROJECT_PATH) {
    config.projectPath = process.env.ENFUSION_PROJECT_PATH;
  }
  if (process.env.ENFUSION_GAME_PATH) {
    config.gamePath = process.env.ENFUSION_GAME_PATH;
  }
  if (process.env.ENFUSION_EXTRACTED_PATH) {
    config.extractedPath = process.env.ENFUSION_EXTRACTED_PATH;
  }
  if (process.env.ENFUSION_MCP_DATA_DIR) {
    config.dataDir = process.env.ENFUSION_MCP_DATA_DIR;
    config.patternsDir = join(process.env.ENFUSION_MCP_DATA_DIR, "patterns");
  }
  if (process.env.ENFUSION_WORKBENCH_HOST) {
    config.workbenchHost = process.env.ENFUSION_WORKBENCH_HOST;
  }
  if (process.env.ENFUSION_SERVER_PATH) config.serverPath = process.env.ENFUSION_SERVER_PATH;
  if (process.env.ENFUSION_STEAMCMD_PATH) config.steamcmdPath = process.env.ENFUSION_STEAMCMD_PATH;
  if (process.env.ENFUSION_SERVER_PROFILE) config.serverProfilePath = process.env.ENFUSION_SERVER_PROFILE;
  if (process.env.ENFUSION_CLIENT_PROFILES) config.clientProfilesRoot = process.env.ENFUSION_CLIENT_PROFILES;
  if (process.env.ENFUSION_PACKED_PATH) config.packedPath = process.env.ENFUSION_PACKED_PATH;
  if (process.env.ENFUSION_ADDONS_DIR) config.addonsDir = process.env.ENFUSION_ADDONS_DIR;
  if (process.env.ENFUSION_WORKSHOP_PATH) config.workshopPath = process.env.ENFUSION_WORKSHOP_PATH;
  if (process.env.ENFUSION_PROTECTED_ADDONS) {
    config.protectedAddons = process.env.ENFUSION_PROTECTED_ADDONS.split(",").map((s) => s.trim()).filter(Boolean);
  }
  if (process.env.ENFUSION_GITHUB_OWNERS) {
    config.githubOwners = process.env.ENFUSION_GITHUB_OWNERS.split(",").map((s) => s.trim()).filter(Boolean);
  }
  if (process.env.ENFUSION_LOG_ROOTS) {
    config.logRoots = process.env.ENFUSION_LOG_ROOTS.split(",").map((s) => s.trim()).filter(Boolean);
  }
  if (process.env.ENFUSION_DEFAULT_MOD) {
    config.defaultMod = process.env.ENFUSION_DEFAULT_MOD;
  }
  setGamePath();
  const lane = parseLane(process.env.ENFUSION_WORKBENCH_LANE);
  const lanesFile = process.env.ENFUSION_LANES_FILE;
  const lanes = lane && lanesFile ? readLaneEntry(lanesFile, lane, () => config) : undefined;
  const entry = lanes?.entry;
  config.lane = lane;
  config.lockScript = process.env.ENFUSION_LOCK_SCRIPT;
  config.lockSession = process.env.ENFUSION_LOCK_SESSION;
  config.workbenchLaneExe = entry?.exe;
  config.workbenchLaneExes = lanes?.exes;
  config.laneNames = lanes?.names;
  config.buildRecords = (process.env.ENFUSION_BUILD_RECORDS ?? "").split(";").map(s => s.trim()).filter(Boolean);
  if (config.buildRecords.some(path => !/^[a-z]:\\/i.test(path))) {
    throw new Error("ENFUSION_BUILD_RECORDS must contain absolute Windows drive paths separated by semicolons");
  }
  config.integrationRef = process.env.ENFUSION_INTEGRATION_REF;
  if (config.integrationRef !== undefined &&
      (!/^[a-z0-9][a-z0-9._/-]*$/i.test(config.integrationRef) || config.integrationRef.includes(".."))) {
    throw new Error("ENFUSION_INTEGRATION_REF must name a local Git ref");
  }
  config.laneIdentity = entry?.identity;
  config.laneLogs = entry?.logs;
  config.wbPortFile = undefined;
  config.profile = config.writeRoots = undefined;
  const rawPort = process.env.ENFUSION_WORKBENCH_PORT;
  const envPort = !lane ? parseInt(rawPort ?? "", 10) : /^\d+$/.test(rawPort?.trim() ?? "") ? Number(rawPort) : NaN;
  if (lane && rawPort !== undefined && !isPort(envPort)) logger.warn(`ENFUSION_WORKBENCH_PORT "${rawPort}" is not a port from 1 to 65535; ignored.`);
  if (isPort(envPort)) {
    config.workbenchPort = envPort;
    config.workbenchPortSource = "env";
  } else if (entry) {
    config.workbenchPort = entry.netApiPort;
    config.workbenchPortSource = "lane";
  } else if (lane === "W1") {
    config.workbenchPort = DEFAULTS.workbenchPort;
    config.workbenchPortSource = "lane-default";
  } else if (lane) {
    throw new Error(
      `ENFUSION_WORKBENCH_LANE ${lane} has no port: set ENFUSION_WORKBENCH_PORT or add ${lane} to the ENFUSION_LANES_FILE. ` +
        `Without a port the MCP would reach W1's Workbench on ${DEFAULTS.workbenchPort}.`
    );
  } else if (config.workbenchPort !== undefined) {
    config.workbenchPortSource = "config";
  } else {
    const found = typeof config.projectPath === "string" && config.projectPath ? readWbPortFile(config.projectPath) : undefined;
    config.workbenchPort = found?.port ?? DEFAULTS.workbenchPort;
    config.workbenchPortSource = found ? "wb-port" : "default";
    config.wbPortFile = found?.file;
  }

  const coalition: unknown = process.env.ENFUSION_COALITION_TOOLS || config.coalitionTools;
  if (coalition !== undefined) config.coalitionTools = coalition === true || (typeof coalition === "string" && /^(on|1|true)$/i.test(coalition.trim()));

  const auth = parseAuthMode(process.env.ENFUSION_SCRIPT_AUTH || config.scriptAuth);
  config.scriptAuth = auth.mode;
  if (auth.invalid !== undefined && !authWarned) {
    authWarned = true;
    logger.warn(`ENFUSION_SCRIPT_AUTH "${auth.invalid}" is not rules, all or off; using rules.`);
  }
  if (process.env.ENFUSION_CRASH_LOGS_DIR) config.crashLogsDir = process.env.ENFUSION_CRASH_LOGS_DIR;
  const autoWatch = parseAutoWatch(process.env.ENFUSION_WB_AUTOWATCH || config.autoWatch);
  config.autoWatch = autoWatch.on;
  if (autoWatch.invalid !== undefined && !autoWatchWarned) {
    autoWatchWarned = true;
    logger.warn(`ENFUSION_WB_AUTOWATCH "${autoWatch.invalid}" is not on or off; automatic watch is off.`);
  }

  function setGamePath() {
    if (process.env.ENFUSION_GAME_PATH || local.gamePath || home.gamePath || config.workbenchPath === DEFAULT_WORKBENCH_PATH) return;
    const candidates = [
      resolve(config.workbenchPath, "..", "Arma Reforger"),
      resolve(config.workbenchPath, "..", "..", "Arma Reforger"),
    ];
    const resolved = candidates.find((p) => existsSync(p));
    if (resolved) {
      config.gamePath = resolved;
    } else {
      config.gamePath = candidates[0];
      logger.warn(
        `Could not locate the Arma Reforger game directory from ENFUSION_WORKBENCH_PATH ` +
          `("${config.workbenchPath}"). Tried: ${candidates.join(" and ")}. ` +
          `Base game tools (asset_search, game_read, game_browse) will not find anything: ` +
          `set ENFUSION_GAME_PATH explicitly.`
      );
    }
  }

  if (!config.extractedPath) {
    const conventional = resolve(config.projectPath, "..", "extracted");
    if (existsSync(conventional)) {
      config.extractedPath = conventional;
    }
  }

  logger.debug("Config loaded", { ...config, lockSession: undefined, toolset: toolset.name });
  return config;
}
