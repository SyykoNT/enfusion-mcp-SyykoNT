import { closeSync, fstatSync, openSync, readSync } from "node:fs";

export const TAIL_SCAN_BYTES = 16 * 1024 * 1024;
const CHUNK = 1024 * 1024;

export function tailLines(file: string, count: number, keep?: (lines: string[]) => ArrayLike<unknown>): { lines: string[]; scanned: number } {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const floor = Math.max(0, size - TAIL_SCAN_BYTES);
    let end = size;
    let carry = Buffer.alloc(0);
    let out: string[] = [];
    while (end > floor && out.length < count) {
      const start = Math.max(floor, end - CHUNK);
      const buf = Buffer.alloc(end - start + carry.length);
      readSync(fd, buf, 0, end - start, start);
      carry.copy(buf, end - start);
      const nl = start === 0 ? -1 : buf.indexOf(10);
      if (start > 0 && nl < 0) {
        carry = buf;
        end = start;
        continue;
      }
      carry = buf.subarray(0, Math.max(0, nl));
      const lines = buf.toString("utf-8", nl + 1).split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
      if (end === size && lines.at(-1) === "") lines.pop();
      end = start;
      const kept = keep ? keep(lines) : undefined;
      out = [...(kept ? lines.filter((_, i) => kept[i]) : lines), ...out];
    }
    return { lines: out.slice(-count), scanned: size - end };
  } finally {
    closeSync(fd);
  }
}
