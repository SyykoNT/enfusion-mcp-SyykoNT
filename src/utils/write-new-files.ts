import { createHash } from "node:crypto";
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { Config } from "../config.js";
import { helper } from "../watchdog/win-helper.js";
import { resolveWriteAddon } from "./game-paths.js";
import { profileLiveWriteRefusal } from "./lane-acting.js";
import { assertWritable, inHandlerFolder, isContained, realSpellingOf, validateFilename } from "./safe-path.js";

type Identity = { dev: bigint; ino: bigint };
type Created = { path: string; id?: Identity; folder: boolean; fd?: number };
const entry = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const same = (a?: Identity, b?: Identity) => !!a && !!b && a.dev === b.dev && a.ino === b.ino;

function verifyCreated(c: Created) {
  const s = entry(c.path);
  if (!s) throw new Error("missing");
  if (!c.id) throw new Error("identity unavailable");
  if (!same(s, c.id) || realpathSync.native(c.path) !== c.path) throw new Error("replaced");
  return s;
}

function leftover(c: Created): string {
  const label = `${c.folder ? "folder" : "file"} ${c.path}`;
  try {
    const s = verifyCreated(c);
    let details = "";
    if (!c.folder) {
      const fd = openSync(c.path, "r");
      try {
        if (!same(c.id, fstatSync(fd, { bigint: true }))) throw new Error("replaced");
        const digest = createHash("sha256"), buf = Buffer.alloc(65536);
        let n: number;
        while ((n = readSync(fd, buf)) > 0) digest.update(buf.subarray(0, n));
        details = `; ${s.size} bytes; SHA-256 ${digest.digest("hex")}`;
      } finally { closeSync(fd); }
    }
    verifyCreated(c);
    return `${label}: created by this call, left in place${details}; written ${s.mtime.toISOString()}. Check its identity before manual cleanup.`;
  } catch (e) {
    return `${label}: ${(e as Error).message}; ${c.folder ? "" : "size, hash and "}write time unavailable.`;
  }
}

export async function writeNewFiles(config: Config, addon: string, files: readonly { path: string; content: string | Buffer }[]): Promise<void> {
  let paths = files.map(f => f.path);
  const dirs = new Map<string, Identity | undefined>();
  const created: Created[] = [];
  const gate = () => {
    if (config.profile !== undefined) {
      const why = profileLiveWriteRefusal(config, [addon, ...paths]);
      if (why) throw new Error(`Refused: ${why} Use an offline addon.`);
    }
  };
  const available = (p: string) => {
    if (entry(p)) throw new Error(`File already exists: ${p}`);
  };
  const verify = (parent: string) => {
    gate();
    for (let p = parent; ; p = dirname(p)) {
      if (!same(dirs.get(p), entry(p)) || realpathSync.native(p) !== p) throw new Error(`Parent changed: ${p}`);
      if (dirname(p) === p) break;
    }
  };
  try {
    const target = resolveWriteAddon(config, { projectPath: realpathSync.native(addon) });
    if ("error" in target) throw new Error(target.error);
    if (config.profile !== undefined && !config.writeRoots?.some(r => {
      const real = realpathSync.native(r);
      return real === resolve(r) && isContained(real, addon);
    })) throw new Error("Refused: target is outside the profile writeRoots.");
    gate();
    assertWritable(config, addon, ...paths);
    if (config.profile === undefined) {
      const spelled = (dir: string) => {
        for (let p = dir; ; p = dirname(p)) {
          if (entry(p)?.isSymbolicLink()) throw new Error(`Refused: linked parent: ${p}`);
          if (dirname(p) === p) break;
        }
        const real = realSpellingOf(dir);
        if (relative(dir, real) !== "") throw new Error(`Refused: linked or differently spelled parent: ${dir}`);
        return real;
      };
      addon = spelled(addon);
      files = files.map(f => {
        if (f.path !== resolve(f.path)) throw new Error(`Outside addon: ${f.path}`);
        if (inHandlerFolder(f.path) || inHandlerFolder(realSpellingOf(f.path))) throw new Error(`Refused: ${f.path} is in the MCP handler folder.`);
        return { ...f, path: join(spelled(dirname(f.path)), basename(f.path)) };
      });
      paths = files.map(f => f.path);
    }
    for (const path of paths) {
      if (path !== resolve(path) || !isContained(addon, path) || path === addon) throw new Error(`Outside addon: ${path}`);
      for (const name of relative(addon, path).split(sep)) validateFilename(name);
      available(path);
      for (let p = dirname(path); !dirs.has(p); p = dirname(p)) {
        const s = entry(p);
        if (s && (!s.isDirectory() || s.isSymbolicLink() || realpathSync.native(p) !== p)) throw new Error(`Refused: linked or differently spelled parent: ${p}`);
        dirs.set(p, s);
        if (dirname(p) === p) break;
      }
    }
    const names = [...dirs.keys(), ...paths];
    if (new Set(process.platform === "win32" ? names.map(p => p.toUpperCase()) : names).size !== names.length)
      throw new Error("Conflicting batch destinations.");
    for (const [p, id] of [...dirs].sort(([a], [b]) => a.length - b.length)) {
      if (id) continue;
      verify(dirname(p));
      mkdirSync(p);
      const c: Created = { path: p, folder: true };
      created.push(c);
      const s = entry(p);
      if (!s?.isDirectory() || realpathSync.native(p) !== p) throw new Error(`New folder changed: ${p}`);
      dirs.set(p, c.id = s);
    }
    for (const { path, content } of files) {
      const beforeWrite = () => { verify(dirname(path)); available(path); };
      if (process.platform === "win32") {
        const r = await helper.createFile(path, Buffer.from(content), beforeWrite);
        if ("refusal" in r) throw new Error(r.refusal);
        if ("unknown" in r) throw new Error(`${r.unknown}\noutcome unknown: ${path} may have been created; identity unknown`);
        if ("unavailable" in r) throw new Error(`Refused: native writer unavailable: ${r.unavailable}. Destination identity unavailable: ${path}`);
        if (!r.created) throw new Error(`Refused: ${path}: ${r.error}`);
        const c: Created = { path, folder: false };
        created.push(c);
        if (!r.ino || !r.dev) throw new Error(r.error ?? "File identity unavailable");
        c.id = { dev: BigInt(r.dev), ino: BigInt(r.ino) };
        if (r.error) throw new Error(r.error);
        continue;
      }
      beforeWrite();
      const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY);
      const c: Created = { path, fd, folder: false };
      created.push(c);
      c.id = fstatSync(fd, { bigint: true });
      verifyCreated(c);
      writeFileSync(fd, content);
    }
    for (const c of created) verifyCreated(c);
  } catch (e) {
    if (!created.length) throw e;
    throw new Error(`Write failed: ${(e as Error).message}\n${created.map(leftover).join("\n")}`);
  } finally {
    for (const c of created) if (c.fd !== undefined) closeSync(c.fd);
  }
}
