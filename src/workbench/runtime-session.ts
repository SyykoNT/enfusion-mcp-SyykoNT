import { randomBytes } from "node:crypto";
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../config.js";
import { myGamesDir } from "../utils/game-paths.js";
import { logger } from "../utils/logger.js";
import { forbiddenReason, forbiddenRoot, isContained, realPathOf, validateFilename, FORBIDDEN_HINT } from "../utils/safe-path.js";
import {
  RUNTIME_MAX_TOKEN_LINES,
  RUNTIME_RETURN_TYPES,
  isRuntimeIdentifier,
  runtimeTokenRelPath,
  runtimeTokenText,
  type RuntimeReturnType,
} from "./runtime-protocol.js";

export const runtimeCallsEnabled = (): boolean => /^ *1 *$/.test(process.env.ENFUSION_RUNTIME_CALLS ?? "");

export interface AllowEntry {
  addon: string;
  componentClass: string;
  method: string;
  returnType: RuntimeReturnType;
}
export type Allowlist = { entries?: AllowEntry[]; error?: undefined } | { error: string };

const code = (e: unknown) => (e as NodeJS.ErrnoException)?.code ?? "unknown error";

function declaresClass(source: string, name: string): boolean {
  const text = source.replace(/\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\.|[^"\\\n])*"?/g, " ");
  for (const m of text.matchAll(new RegExp(`(?<![A-Za-z0-9_])class\\s+${name}(?![A-Za-z0-9_])`, "g"))) {
    const before = text.slice(0, m.index).trimEnd().replace(/(?<![A-Za-z0-9_])sealed$/, "").trimEnd();
    if (!/(?<![A-Za-z0-9_])modded$/.test(before.slice(-7))) return true;
  }
  return false;
}

function folderDeclares(dir: string, name: string): boolean {
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isSymbolicLink()) continue;
      const path = join(dir, e.name);
      if (e.isDirectory()) {
        if (folderDeclares(path, name)) return true;
      } else if (e.isFile() && /\.c$/i.test(e.name)) {
        try {
          if (declaresClass(readFileSync(path, "utf8"), name)) return true;
        } catch {
        }
      }
    }
  } catch {
  }
  return false;
}

function addonProblem(projectPath: string, { addon, componentClass }: AllowEntry): string | undefined {
  const dir = join(projectPath, addon);
  try {
    const root = realPathOf(projectPath);
    if (!statSync(dir).isDirectory()) return `${dir} is not a folder`;
    const real = realPathOf(dir);
    if (real === root || !isContained(root, real)) return `${dir} leads outside the project path ${projectPath}`;
  } catch (e) {
    return `${dir} cannot be read (${code(e)})`;
  }
  const scripts = join(dir, "Scripts");
  const game = join(scripts, "Game");
  try {
    if (lstatSync(scripts).isDirectory() && lstatSync(game).isDirectory() && folderDeclares(game, componentClass)) return undefined;
  } catch {
  }
  return `no .c file under ${game} declares class ${componentClass}`;
}

const KEYS = ["addon", "componentClass", "method", "returnType"] as const;

function entryProblem(entry: unknown, seen: Set<string>): string | undefined {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return "not an object";
  const keys = Object.keys(entry);
  const missing = KEYS.find((k) => !keys.includes(k));
  if (missing) return `missing key "${missing}"`;
  const extra = keys.find((k) => !(KEYS as readonly string[]).includes(k));
  if (extra !== undefined) return `unknown key "${extra}"`;
  const e = entry as Record<(typeof KEYS)[number], unknown>;
  const notString = KEYS.find((k) => typeof e[k] !== "string");
  if (notString) return `"${notString}" must be a string`;
  if (!isRuntimeIdentifier(e.componentClass)) return `"componentClass" is not an identifier`;
  if (!isRuntimeIdentifier(e.method)) return `"method" is not an identifier`;
  if (!(RUNTIME_RETURN_TYPES as readonly unknown[]).includes(e.returnType)) return `"returnType" must be one of ${RUNTIME_RETURN_TYPES.join(", ")}`;
  try {
    validateFilename(e.addon as string);
  } catch {
    return `"addon" must be one folder name`;
  }
  const pair = `${e.componentClass} ${e.method}`;
  if (seen.has(pair)) return `repeats ${e.componentClass}.${e.method}`;
  seen.add(pair);
  return undefined;
}

export function readAllowlist(path: string | undefined, projectPath: string): Allowlist {
  if (!path) return {};
  const bad = (why: string) => ({ error: `runtime allowlist ${path}: ${why}` });
  let data: unknown;
  let text: string;
  let bytes: Buffer;
  try {
    const stat = statSync(path);
    if (stat.isDirectory()) return bad("is a folder");
    if (!stat.isFile()) return bad("is not a file");
    bytes = readFileSync(path);
  } catch (e) {
    return bad(code(e) === "ENOENT" ? "not found" : `cannot be read (${code(e)})`);
  }
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return bad("is not valid UTF-8");
  }
  try {
    data = JSON.parse(text);
  } catch (e) {
    return bad(`is not valid JSON (${(e as Error).message})`);
  }
  if (!Array.isArray(data)) return { error: "allowlist must be an array" };
  const seen = new Set<string>();
  const max = RUNTIME_MAX_TOKEN_LINES - 1;
  for (const [i, entry] of data.entries()) {
    const why = i >= max ? `more than ${max} entries` : entryProblem(entry, seen);
    if (why) return bad(`entry ${i}: ${why}`);
  }
  const entries = data as AllowEntry[];
  for (const [i, entry] of entries.entries()) {
    const why = addonProblem(projectPath, entry);
    if (why) return bad(`entry ${i} (${entry.addon}, ${entry.componentClass}.${entry.method}): ${why}`);
  }
  return { entries };
}

const TOKEN_FOLDERS = ["EnfusionMCP", "runtime"];
const samePath = (a: string, b: string) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

function lstatIfThere(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (e) {
    if (code(e) === "ENOENT") return undefined;
    throw e;
  }
}

function proveFolder(dir: string): void {
  if (!lstatSync(dir).isDirectory() || !samePath(realpathSync.native(dir), dir)) {
    throw Object.assign(new Error(`${dir} is not a real folder`), { code: "NOT_A_REAL_FOLDER" });
  }
}

function realFolders(base: string, names: string[], create = false): string {
  let dir = base;
  proveFolder(dir);
  for (const name of names) {
    const parent = dir;
    dir = join(parent, name);
    if (create && !lstatIfThere(dir)) {
      proveFolder(parent);
      try {
        mkdirSync(dir);
      } catch (e) {
        if (code(e) !== "EEXIST") throw e;
      }
    }
    proveFolder(dir);
  }
  return dir;
}

const fileError = (op: string, folder: string, e: unknown) =>
  new Error(`refused: could not ${op} in ${folder} (${code(e) === "NOT_A_REAL_FOLDER" ? "a link or a file is in the way" : code(e)})`);

export interface RuntimeSessionDeps {
  profileRoot: () => string;
  newToken: () => string;
  open: (path: string) => number;
  write: (fd: number, text: string) => void;
  unlink: (path: string) => void;
}

const DEPS: RuntimeSessionDeps = {
  profileRoot: () => process.env.ENFUSION_WORKBENCH_PROFILE || join(myGamesDir(), "ArmaReforgerWorkbench"),
  newToken: () => randomBytes(16).toString("hex"),
  open: (path) => openSync(path, "wx"),
  write: (fd, text) => writeFileSync(fd, text),
  unlink: unlinkSync,
};

type FileId = { dev: bigint; ino: bigint };
const fileId = (fd: number): FileId => fstatSync(fd, { bigint: true });

function unlinkProved(d: RuntimeSessionDeps, root: string, name: string, id: FileId): void {
  const path = join(realFolders(root, TOKEN_FOLDERS), name);
  const now = lstatSync(path, { bigint: true });
  if (now.isFile() && now.dev === id.dev && now.ino === id.ino) d.unlink(path);
}

type Held = { token: string; root: string; key: string };

const atExit = new Set<() => void>();
const onExit = () => atExit.forEach((log) => log());

export class RuntimeSession {
  private readonly d: RuntimeSessionDeps;
  private listed?: Allowlist;
  private root?: string;
  private held?: Held;
  private closed = false;

  constructor(
    server: McpServer,
    private readonly config: Config,
    deps: Partial<RuntimeSessionDeps> = {}
  ) {
    this.d = { ...DEPS, ...deps };
    const previous = server.server.onclose;
    const hook = () => {
      try {
        previous?.();
      } finally {
        if (server.server.onclose === hook) server.server.onclose = previous;
        this.close();
      }
    };
    server.server.onclose = hook;
  }

  allowlist(): Allowlist {
    return (this.listed ??= readAllowlist(process.env.ENFUSION_RUNTIME_ALLOWLIST, this.config.projectPath));
  }

  get secret(): string | undefined {
    return this.held?.token;
  }

  get profile(): string | undefined {
    return this.held?.root;
  }

  async token(allow: readonly AllowEntry[], key = ""): Promise<string> {
    if (this.closed) throw new Error("refused: this session is closed");
    if (!this.held) this.create(allow, key);
    if (this.held!.key !== key) throw new Error("refused: the Workbench run changed; start a new session");
    this.checkTokenFile();
    return this.held!.token;
  }

  checkTokenFile(): void {
    const { token, root, key } = this.held!;
    const folder = join(root, ...TOKEN_FOLDERS);
    let there = false;
    try {
      realFolders(root, TOKEN_FOLDERS);
      there = lstatSync(join(root, runtimeTokenRelPath(token, key))).isFile();
    } catch (e) {
      if (code(e) !== "ENOENT") throw fileError("check the token file", folder, e);
    }
    if (!there) throw new Error("session token file is gone; start a new session");
  }

  private profileFolder(): string {
    const dir = join(this.d.profileRoot(), "profile");
    let real: string;
    try {
      if (!statSync(dir).isDirectory()) throw Object.assign(new Error(), { code: "ENOTDIR" });
      real = realpathSync.native(dir);
    } catch (e) {
      throw new Error(`refused: the Workbench profile folder ${dir} is not there (${code(e)}); set ENFUSION_WORKBENCH_PROFILE to the folder that holds Workbench's "profile" folder`);
    }
    const forbidden = forbiddenRoot(this.config, real);
    if (forbidden) throw new Error(`refused: ${real} ${forbiddenReason(real, forbidden, FORBIDDEN_HINT)}; nothing was written`);
    return real;
  }

  private create(allow: readonly AllowEntry[], key: string): void {
    const d = this.d;
    const root = (this.root ??= this.profileFolder());
    const folder = join(root, ...TOKEN_FOLDERS);
    try {
      realFolders(root, TOKEN_FOLDERS, true);
    } catch (e) {
      throw fileError("create the token folder", folder, e);
    }

    const token = d.newToken();
    const name = `${token}${key}.token`;
    const file = join(root, runtimeTokenRelPath(token, key));
    const text = runtimeTokenText(token, allow);

    let fd: number;
    try {
      realFolders(root, TOKEN_FOLDERS);
      fd = d.open(file);
    } catch (e) {
      throw fileError("create the token file", folder, e);
    }
    let created: FileId | undefined;
    try {
      try {
        created = fileId(fd);
        d.write(fd, text);
      } finally {
        closeSync(fd);
      }
    } catch (e) {
      try {
        if (created) unlinkProved(d, root, name, created);
      } catch {
      }
      throw fileError("write the token file", folder, e);
    }

    this.held = { token, root, key };
    if (!atExit.size) process.on("exit", onExit);
    atExit.add(this.logLeft);
  }

  private readonly logLeft = (): void => {
    if (this.held) logger.warn(`This session's runtime token file was left in ${join(this.held.root, ...TOKEN_FOLDERS)}; you can remove it by hand.`);
  };

  private close(): void {
    this.closed = true;
    if (!atExit.delete(this.logLeft)) return;
    this.logLeft();
    if (!atExit.size) process.off("exit", onExit);
  }
}
