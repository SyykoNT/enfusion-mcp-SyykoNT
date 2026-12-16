import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, ftruncateSync, lstatSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";

export function lineEndingOf(path: string): "\r\n" | "\n" | undefined {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  try {
    const buf = Buffer.alloc(65536);
    let crlf = false, lf = false, prev = 0, pos = 0, n: number;
    while ((n = readSync(fd, buf, 0, buf.length, pos)) > 0) {
      for (let i = buf.indexOf(10); i >= 0 && i < n; i = buf.indexOf(10, i + 1)) {
        if ((i ? buf[i - 1] : prev) === 13) crlf = true; else lf = true;
      }
      if (crlf && lf) return undefined;
      prev = buf[n - 1];
      pos += n;
    }
    return crlf ? "\r\n" : lf ? "\n" : undefined;
  } finally {
    closeSync(fd);
  }
}

export const withLineEnding = (text: string, eol: string | undefined) => (eol ? text.replace(/\r?\n/g, eol) : text);

export function rewriteFile(path: string, data: string | Buffer, keepEol = true): number {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st && !st.isFile()) throw new Error(`Refused: ${path} is a link or not a regular file. It was not changed.`);
  if (st && st.nlink > 1) throw new Error(`Refused: ${path} has a second hard link, so writing it would also change the other copy. It was not changed.`);
  const bytes = Buffer.from(keepEol && typeof data === "string" ? withLineEnding(data, lineEndingOf(path)) : data);
  const temp = join(dirname(path), `.${randomUUID().slice(0, 8)}.tmp`);
  const fd = openSync(temp, "wx", st ? Number(st.mode & 0o777) : undefined);
  try {
    try {
      writeFileSync(fd, bytes);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
  } catch (e) {
    rmSync(temp, { force: true });
    throw e;
  }
  return bytes.length;
}

export function overwriteInPlace(path: string, data: string | Buffer): void {
  const id = (s: { dev: bigint; ino: bigint }) => `${s.dev}:${s.ino}`;
  const before = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!before) return writeFileSync(path, data, { flag: "wx" });
  const fd = openSync(path, "r+");
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!before.isFile() || id(before) !== id(st) || st.nlink > 1n) throw new Error(`Refused: ${path} is a link, not a regular file or has a second hard link. It was not changed.`);
    if (!data.length) return ftruncateSync(fd);
    const old = readFileSync(fd);
    const put = (bytes: Buffer) => {
      ftruncateSync(fd);
      for (let off = 0; off < bytes.length;) off += writeSync(fd, bytes, off, bytes.length - off, off);
    };
    try {
      put(Buffer.from(data));
    } catch (e) {
      put(old);
      throw e;
    }
  } finally {
    closeSync(fd);
  }
}

export function createNewFiles(files: [path: string, text: string][]): void {
  const taken = files.filter(([p]) => lstatSync(p, { throwIfNoEntry: false }));
  if (taken.length) throw new Error(`File already exists: ${taken.map(([p]) => p).join(", ")}. Nothing was written; rename or remove it first.`);
  const created: string[] = [];
  try {
    for (const [p, text] of files) {
      const fd = openSync(p, "wx");
      created.push(p);
      try {
        writeFileSync(fd, text, "utf-8");
      } finally {
        closeSync(fd);
      }
    }
  } catch (e) {
    throw new Error(`${(e as Error).message}${created.length ? `. Created by this call and left in place: ${created.join(", ")}; remove them before a retry.` : ""}`);
  }
}
