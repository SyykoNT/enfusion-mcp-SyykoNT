import { closeSync, openSync, readSync } from "node:fs";

export function peFileVersion(file: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const f = fd;
    return versionOf((off, len) => {
      const b = Buffer.alloc(len);
      if (readSync(f, b, 0, len, off) < len) throw new Error("short read");
      return b;
    });
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function peBufferVersion(bytes: Buffer): string | undefined {
  try {
    return versionOf((off, len) => {
      if (len > bytes.length - off) throw new Error("short read");
      return bytes.subarray(off, off + len);
    }, true);
  } catch {
    return undefined;
  }
}

function strictVersion(info: Buffer): string | undefined {
  const align = (n: number) => (n + 3) & ~3;
  let text: string | undefined;
  let fixed: string | undefined;
  const block = (at: number, end: number, depth: number): number => {
    const bad = () => new Error("bad version resource");
    if (at + 6 > end) throw bad();
    const length = info.readUInt16LE(at), valueLength = info.readUInt16LE(at + 2), type = info.readUInt16LE(at + 4);
    const stop = at + length;
    if (length < 6 || stop > end) throw bad();
    let nul = at + 6;
    while (nul + 2 <= stop && info.readUInt16LE(nul)) nul += 2;
    if (nul + 2 > stop) throw bad();
    const key = info.toString("utf16le", at + 6, nul);
    const value = valueLength ? align(nul + 2) : nul + 2;
    const valueEnd = value + valueLength * (type === 1 ? 2 : 1);
    if (valueLength && valueEnd > stop) throw bad();
    if (depth === 0) {
      if (key !== "VS_VERSION_INFO" || valueEnd - value < 16 || info.readUInt32LE(value) !== 0xfeef04bd) throw bad();
      const ms = info.readUInt32LE(value + 8), ls = info.readUInt32LE(value + 12);
      fixed = `${ms >>> 16}.${ms & 0xffff}.${ls >>> 16}.${ls & 0xffff}`;
    }
    if (depth === 3 && key === "FileVersion") {
      const raw = info.toString("utf16le", value, valueEnd);
      if (!raw.endsWith("\0")) throw bad();
      text ??= raw.match(/^(\d+\.\d+\.\d+\.\d+)\0/)?.[1];
    }
    if (depth < 3) for (let child = align(valueEnd); child < stop; child = align(block(child, stop, depth + 1)));
    return stop;
  };
  block(0, info.length, 0);
  return text ?? fixed;
}

function versionOf(read: (off: number, len: number) => Buffer, strict = false): string | undefined {
  const dos = read(0, 64);
  if (dos.readUInt16LE(0) !== 0x5a4d) return undefined;
  const pe = dos.readUInt32LE(0x3c);
  const coff = read(pe, 24);
  if (coff.readUInt32LE(0) !== 0x4550) return undefined;
  const sections = coff.readUInt16LE(6);
  const optSize = coff.readUInt16LE(20);
  if (!sections || sections > 96 || optSize < 112 || optSize > 1024) return undefined;
  const opt = read(pe + 24, optSize);
  const dirAt = opt.readUInt16LE(0) === 0x20b ? 112 : 96;
  const rsrcRva = opt.readUInt32LE(dirAt + 16);
  if (!rsrcRva) return undefined;
  const table = read(pe + 24 + optSize, 40 * sections);
  const toOffset = (rva: number): number => {
    for (let i = 0; i < sections; i++) {
      const virtualSize = table.readUInt32LE(i * 40 + 8), va = table.readUInt32LE(i * 40 + 12), rawSize = table.readUInt32LE(i * 40 + 16), raw = table.readUInt32LE(i * 40 + 20);
      if (rva >= va && rva < va + Math.max(virtualSize, rawSize)) return raw + (rva - va);
    }
    throw new Error("RVA outside every section");
  };
  const base = toOffset(rsrcRva);
  const entry = (dirOff: number, id?: number): number => {
    const head = read(base + dirOff, 16);
    const named = head.readUInt16LE(12), ids = head.readUInt16LE(14);
    if (named + ids === 0 || named + ids > 256) throw new Error("bad resource directory");
    const entries = read(base + dirOff + 16, (named + ids) * 8);
    for (let i = 0; i < named + ids; i++) {
      if (id === undefined || (i >= named && entries.readUInt32LE(i * 8) === id)) return entries.readUInt32LE(i * 8 + 4);
    }
    throw new Error("resource type not found");
  };
  const type = entry(0, 16) & 0x7fffffff;
  const lang = entry(type) & 0x7fffffff;
  const data = read(base + (entry(lang) & 0x7fffffff), 8);
  const at = toOffset(data.readUInt32LE(0)), size = data.readUInt32LE(4);
  if (strict) return strictVersion(read(at, size));
  const info = read(at, Math.min(Math.max(size, 56), 65536));
  if (info.readUInt32LE(40) !== 0xfeef04bd) return undefined;
  const text = info.subarray(0, info.length & ~1).toString("utf16le").match(/FileVersion\0+(\d+\.\d+\.\d+\.\d+)\0/);
  if (text) return text[1];
  const ms = info.readUInt32LE(48), ls = info.readUInt32LE(52);
  return `${ms >>> 16}.${ms & 0xffff}.${ls >>> 16}.${ls & 0xffff}`;
}
