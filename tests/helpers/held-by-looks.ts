import { appendFileSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import type * as HeldFiles from "../../src/utils/held-files.js";

export async function heldByLooks(orig: <T>() => Promise<T>): Promise<typeof HeldFiles> {
  const m = await orig<typeof HeldFiles>();
  m.heldSeam.looks = true;
  const writing = (path: string, o: HeldFiles.HoldOptions): HeldFiles.Held | undefined => {
    const held = m.holdByLooks(path, o);
    if (!held) return undefined;
    const puts: { file: string; backup?: string }[] = [];
    return {
      ...held,
      async del(name) {
        unlinkSync(join(path, name));
      },
      async create(name, data) {
        try {
          writeFileSync(join(path, name), data, { flag: "wx" });
          return true;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
          throw e;
        }
      },
      async remove(name) {
        if (!lstatSync(join(path, name), { throwIfNoEntry: false })) return "missing";
        unlinkSync(join(path, name));
        return "removed";
      },
      async put(name, data, old) {
        const file = join(path, name);
        const temp = join(path, `.emcp-tmp-${randomBytes(8).toString("hex")}`);
        writeFileSync(temp, data, { flag: "wx" });
        let backup: string | undefined;
        try {
          if (old) renameSync(file, (backup = join(path, `.emcp-old-${randomBytes(8).toString("hex")}`)));
          linkSync(temp, file);
        } catch (e) {
          if (backup) renameSync(backup, file);
          throw e;
        } finally {
          unlinkSync(temp);
        }
        puts.push({ file, backup });
      },
      async append(name, line, comment) {
        const file = join(path, name);
        const text = lstatSync(file, { throwIfNoEntry: false }) ? readFileSync(file, "utf-8") : "";
        if (text.split(/\r?\n/).includes(line)) return "present";
        appendFileSync(file, `${text && !text.endsWith("\n") ? "\n" : ""}${comment}\n${line}\n`);
        return "added";
      },
      async commit() {
        for (const p of puts.splice(0)) if (p.backup) unlinkSync(p.backup);
        return [];
      },
      async rollback() {
        for (const p of puts.splice(0).reverse()) {
          unlinkSync(p.file);
          if (p.backup) renameSync(p.backup, p.file);
        }
        return [];
      },
    };
  };
  return {
    ...m,
    assertHeldWrites: () => {},
    hold: async (path, o = {}) => writing(resolve(path), o),
    holdBelow: async (home, parts) => {
      if (lstatSync(home, { throwIfNoEntry: false })?.isSymbolicLink()) throw new m.LinkRefused(`refused: ${home} is a junction, link or other reparse point`);
      mkdirSync(home, { recursive: true });
      const root = realpathSync.native(home);
      const dir = join(root, ...parts);
      for (let i = 1; i <= parts.length; i++) {
        const at = join(root, ...parts.slice(0, i));
        if (lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) throw new m.LinkRefused(`refused: ${at} is a junction, link or other reparse point`);
      }
      return { dir, held: writing(dir, { from: root, create: true })! };
    },
  };
}

export const heldWhereItCan = async (orig: <T>() => Promise<T>): Promise<typeof HeldFiles> =>
  process.platform === "win32" ? orig<typeof HeldFiles>() : heldByLooks(orig);
