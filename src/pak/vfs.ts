import { openSync, readSync, closeSync, readdirSync, existsSync } from "node:fs";
import { basename, dirname, join, extname } from "node:path";
import { byPrecedence } from "./rdb.js";
import { inflateRawSync, inflateSync } from "node:zlib";
import { parsePakIndex, type PakIndex, type PakDirEntry, type PakFileEntry } from "./reader.js";
import { logger } from "../utils/logger.js";

export interface VfsEntry {
  name: string;
  isDirectory: boolean;
  size: number;
}

export const MAX_PAK_ENTRY_BYTES = 512 * 1024 * 1024;

interface FileRef {
  pakPath: string;
  dataStart: number;
  dataEnd: number;
  entry: PakFileEntry;
  originalPath: string;
}

export class PakVirtualFS {
  private static instance: PakVirtualFS | null = null;
  private static instanceGamePath: string | null = null;

  readonly unread: string[] = [];
  private fileIndex = new Map<string, FileRef>();
  private twins = new Map<string, string[]>();
  private root: PakDirEntry = { kind: "dir", name: "", children: new Map() };

  static invalidate(): void {
    PakVirtualFS.instance = null;
    PakVirtualFS.instanceGamePath = null;
  }

  static get(gamePath: string): PakVirtualFS | null {
    if (PakVirtualFS.instance && PakVirtualFS.instanceGamePath === gamePath) {
      return PakVirtualFS.instance;
    }

    const addonsPath = join(gamePath, "addons");
    if (!existsSync(addonsPath)) return null;

    let pakFiles: string[];
    try {
      const topEntries = readdirSync(addonsPath, { withFileTypes: true });
      pakFiles = topEntries
        .filter((e) => e.isFile() && extname(e.name).toLowerCase() === ".pak")
        .map((e) => join(addonsPath, e.name));

      for (const entry of topEntries) {
        if (!entry.isDirectory()) continue;
        try {
          const subEntries = readdirSync(join(addonsPath, entry.name), { withFileTypes: true });
          for (const sub of subEntries) {
            if (sub.isFile() && extname(sub.name).toLowerCase() === ".pak") {
              pakFiles.push(join(addonsPath, entry.name, sub.name));
            }
          }
        } catch {
        }
      }

      pakFiles.sort((a, b) => byPrecedence(basename(dirname(a)), basename(dirname(b))) || (a < b ? -1 : 1));
    } catch {
      return null;
    }

    if (pakFiles.length === 0) return null;

    const vfs = new PakVirtualFS(pakFiles);
    PakVirtualFS.instance = vfs;
    PakVirtualFS.instanceGamePath = gamePath;
    return vfs;
  }

  static forPaks(pakFiles: string[]): PakVirtualFS {
    return new PakVirtualFS(pakFiles);
  }

  private constructor(pakFiles: string[]) {
    const start = Date.now();
    let totalFiles = 0;

    for (const pakPath of pakFiles) {
      try {
        const index = parsePakIndex(pakPath);
        const count = this.mergeTree(this.root, index.root, index, "");
        totalFiles += count;
      } catch (e) {
        this.unread.push(pakPath);
        logger.warn(`Failed to parse pak file ${pakPath}: ${e}`);
      }
    }

    const elapsed = Date.now() - start;
    logger.info(
      `PAK VFS initialized: ${pakFiles.length} pak files, ${totalFiles} entries, ` +
      `${this.fileIndex.size} files indexed in ${elapsed}ms`
    );
  }

  listDir(virtualPath: string): VfsEntry[] {
    const dir = this.resolveDir(virtualPath);
    if (!dir) return [];

    const entries: VfsEntry[] = [];
    for (const [, child] of dir.children) {
      if (child.kind === "dir") {
        entries.push({ name: child.name, isDirectory: true, size: 0 });
      } else {
        entries.push({ name: child.name, isDirectory: false, size: child.decompressedLen });
      }
    }
    return entries;
  }

  exists(virtualPath: string): boolean {
    const norm = normalizePath(virtualPath);
    if (norm === "") return true;
    return this.fileIndex.has(norm) || this.resolveDir(norm) !== null;
  }

  readFile(virtualPath: string, fds?: Map<string, number>): Buffer {
    const norm = normalizePath(virtualPath);
    const ref = this.fileIndex.get(norm);
    if (!ref) {
      throw new Error(`File not found in pak: ${virtualPath}`);
    }

    const { pakPath, entry, dataStart, dataEnd } = ref;
    const readLen = entry.compressed ? entry.compressedLen : entry.decompressedLen;
    const pak = pakPath.split(/[\\/]/).pop();
    if (Math.max(entry.decompressedLen, readLen) > MAX_PAK_ENTRY_BYTES) {
      throw new Error(`"${virtualPath}" in ${pak} claims ${Math.max(entry.decompressedLen, readLen)} bytes, too large for a pak entry (limit ${MAX_PAK_ENTRY_BYTES}): the pak index is damaged`);
    }
    if (entry.offset < dataStart || entry.offset + readLen > dataEnd || (!entry.compressed && entry.compressedLen !== entry.decompressedLen)) {
      throw new Error(`"${virtualPath}" in ${pak} lies outside the DATA chunk or its sizes disagree (${readLen} bytes at ${entry.offset}): the pak index is damaged`);
    }

    const shared = fds?.get(pakPath);
    const fd = shared ?? openSync(pakPath, "r");
    if (fds && shared === undefined) fds.set(pakPath, fd);
    try {
      const buf = Buffer.alloc(readLen);
      const position = entry.offset;
      const bytesRead = readSync(fd, buf, 0, readLen, position);
      if (bytesRead < readLen) {
        throw new Error(
          `Truncated read from pak: expected ${readLen} bytes, got ${bytesRead}`
        );
      }

      if (entry.compressed) {
        const limit = { maxOutputLength: Math.max(1, entry.decompressedLen) };
        const over = (e: unknown) => (e as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE"
          ? new Error(`"${virtualPath}" in ${pak} decodes to more than the ${entry.decompressedLen} bytes its index says: the pak is damaged`)
          : undefined;
        let out: Buffer;
        try {
          out = inflateSync(buf, limit);
        } catch (zlibErr) {
          const tooBig = over(zlibErr);
          if (tooBig) throw tooBig;
          try {
            out = inflateRawSync(buf, limit);
          } catch (rawErr) {
            const rawTooBig = over(rawErr);
            if (rawTooBig) throw rawTooBig;
            throw new Error(
              `Cannot decompress "${virtualPath}" from ${pakPath.split(/[\\/]/).pop()}: ` +
                `tried zlib and raw deflate (${(zlibErr as Error).message}). The entry may use ` +
                `an unknown compression, or be encrypted.`
            );
          }
        }
        if (out.length !== entry.decompressedLen) {
          throw new Error(`"${virtualPath}" in ${pak} decodes to ${out.length} bytes, the index says ${entry.decompressedLen}: the pak is damaged`);
        }
        return out;
      }
      return buf;
    } finally {
      if (!fds) closeSync(fd);
    }
  }

  withOpenPaks<T>(fn: (read: (virtualPath: string) => Buffer) => T): T {
    const fds = new Map<string, number>();
    let open = true;
    try {
      return fn((p) => {
        if (!open) throw new Error("withOpenPaks reader used after its callback returned");
        return this.readFile(p, fds);
      });
    } finally {
      open = false;
      for (const fd of fds.values()) closeSync(fd);
    }
  }

  readTextFile(virtualPath: string): string {
    return this.readFile(virtualPath).toString("utf-8");
  }

  originalPath(virtualPath: string): string | undefined {
    return this.fileIndex.get(normalizePath(virtualPath))?.originalPath;
  }

  caseTwins(virtualPath: string): string[] | undefined {
    return this.twins.get(normalizePath(virtualPath));
  }

  fileSize(virtualPath: string): number {
    const norm = normalizePath(virtualPath);
    const ref = this.fileIndex.get(norm);
    return ref ? ref.entry.decompressedLen : -1;
  }

  allFilePaths(): string[] {
    return Array.from(this.fileIndex.values()).map((ref) => ref.originalPath);
  }

  get fileCount(): number {
    return this.fileIndex.size;
  }

  private mergeTree(
    target: PakDirEntry,
    source: PakDirEntry,
    index: PakIndex,
    pathPrefix: string
  ): number {
    let count = 0;

    for (const [name, child] of source.children) {
      const childPath = pathPrefix ? `${pathPrefix}/${name}` : name;
      const key = name.toLowerCase();

      if (child.kind === "dir") {
        let targetChild = target.children.get(key);
        if (!targetChild || targetChild.kind !== "dir") {
          targetChild = { kind: "dir", name, children: new Map() };
          target.children.set(key, targetChild);
        }
        count += this.mergeTree(targetChild, child, index, childPath);
      } else {
        const norm = normalizePath(childPath);
        const had = this.fileIndex.get(norm);
        if (had && had.originalPath !== childPath && dirname(had.pakPath) === dirname(index.pakPath)) {
          this.twins.set(norm, [...new Set([...(this.twins.get(norm) ?? [had.originalPath]), childPath])]);
        }
        if (!this.fileIndex.has(norm)) {
          target.children.set(key, child);
          this.fileIndex.set(norm, {
            pakPath: index.pakPath,
            dataStart: index.dataStart,
            dataEnd: index.dataEnd,
            entry: child,
            originalPath: childPath,
          });
          count++;
        }
      }
    }

    return count;
  }

  private resolveDir(virtualPath: string): PakDirEntry | null {
    const norm = normalizePath(virtualPath);
    if (norm === "") return this.root;

    const parts = norm.split("/");
    let current: PakDirEntry = this.root;

    for (const part of parts) {
      const child = current.children.get(part);
      if (!child || child.kind !== "dir") return null;
      current = child;
    }

    return current;
  }
}

function normalizePath(p: string): string {
  return p
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "")
    .replace(/\/+/g, "/")
    .toLowerCase();
}
