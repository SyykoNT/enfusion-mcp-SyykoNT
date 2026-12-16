import { describe, it, expect } from "vitest";
import { BmpError, decodeBmp } from "../../src/utils/bmp.js";

type Rgb = [number, number, number];

function bmp(rows: Rgb[][], { bits = 24, topDown = false, compression = 0, masks = [0x00ff0000, 0x0000ff00, 0x000000ff], header = 40 } = {}): Buffer {
  const width = rows[0].length;
  const stride = Math.floor((bits * width + 31) / 32) * 4;
  const offset = 14 + header + (compression === 3 && header === 40 ? 12 : 0);
  const out = Buffer.alloc(offset + stride * rows.length);
  out.write("BM", 0, "latin1");
  out.writeUInt32LE(out.length, 2);
  out.writeUInt32LE(offset, 10);
  out.writeUInt32LE(header, 14);
  out.writeInt32LE(width, 18);
  out.writeInt32LE(topDown ? -rows.length : rows.length, 22);
  out.writeUInt16LE(1, 26);
  out.writeUInt16LE(bits, 28);
  out.writeUInt32LE(compression, 30);
  if (compression === 3) masks.forEach((m, i) => out.writeUInt32LE(m, 54 + i * 4));
  rows.forEach((row, y) => {
    const at = offset + (topDown ? y : rows.length - 1 - y) * stride;
    row.forEach(([r, g, b], x) => out.set([b, g, r], at + x * (bits / 8)));
  });
  return out;
}

const ROWS: Rgb[][] = [
  [[1, 2, 3], [4, 5, 6], [7, 8, 9]],
  [[10, 11, 12], [13, 14, 15], [16, 17, 18]],
];
const RGBA = Buffer.from(ROWS.flat().flatMap((p) => [...p, 255]));

describe("decodeBmp", () => {
  it.each([
    ["24 bit bottom-up, padded rows", {}],
    ["24 bit top-down", { topDown: true }],
    ["32 bit BI_RGB", { bits: 32 }],
    ["32 bit BI_BITFIELDS with the standard masks", { bits: 32, compression: 3 }],
    ["a V4 header, 24 bit", { header: 108 }],
    ["a V4 header, bit fields", { header: 108, bits: 32, compression: 3 }],
    ["a V5 header, 32 bit BI_RGB", { header: 124, bits: 32 }],
    ["a V5 header, bit fields", { header: 124, bits: 32, compression: 3 }],
  ])("%s", (_name, options) => {
    const image = decodeBmp(bmp(ROWS, options));
    expect([image.width, image.height]).toEqual([3, 2]);
    expect(image.data.equals(RGBA)).toBe(true);
  });

  const patched = (at: number, value: number, size: 2 | 4 = 4) => {
    const b = bmp(ROWS);
    if (size === 2) b.writeUInt16LE(value, at);
    else b.writeInt32LE(value, at);
    return b;
  };
  const huge = () => {
    const b = patched(18, 4001);
    b.writeInt32LE(4000, 22);
    return b;
  };
  it.each([
    ["not BM", () => Buffer.concat([Buffer.from("XX"), bmp(ROWS).subarray(2)]), "not a BMP file"],
    ["bit count 8", () => patched(28, 8, 2), "bit count 8 is not supported"],
    ["compression 1", () => patched(30, 1), "compression 1 is not supported"],
    ["bad masks", () => bmp(ROWS, { bits: 32, compression: 3, masks: [0xff, 0xff00, 0xff0000] }), "colour masks are not the standard 32 bit ones"],
    ["bit fields on 24 bit", () => patched(30, 3), "colour masks are not the standard 32 bit ones"],
    ["offset past end", () => patched(10, 5000), "pixel data offset 5000 is not inside the file"],
    ["truncated pixels", () => bmp(ROWS).subarray(0, 70), "pixel data is truncated"],
    ["zero width", () => patched(18, 0), "size 0 x 2 is not allowed"],
    ["over 16,000,000 pixels", huge, "size 4001 x 4000 is not allowed"],
    ["two planes", () => patched(26, 2, 2), "2 planes are not supported"],
    ["old header", () => patched(14, 12), "header of 12 bytes is not supported"],
    ...[41, 51, 52, 56].map((n): [string, () => Buffer, string] => [`a ${n} byte header`, () => bmp(ROWS, { header: n }), `header of ${n} bytes is not supported`]),
    [
      "pixels over the masks of a 40 byte header",
      () => {
        const b = bmp(ROWS, { bits: 32, compression: 3 });
        b.writeUInt32LE(54, 10);
        return b;
      },
      "pixel data offset 54 is not inside the file",
    ],
    [
      "pixels inside a V4 header",
      () => {
        const b = bmp(ROWS, { header: 108 });
        b.writeUInt32LE(54, 10);
        return b;
      },
      "pixel data offset 54 is not inside the file",
    ],
    ["a file cut before the header size", () => bmp(ROWS).subarray(0, 17), "truncated"],
    ["a file cut inside a 40 byte header", () => bmp(ROWS).subarray(0, 53), "truncated"],
    ["a file cut inside the masks", () => bmp(ROWS, { bits: 32, compression: 3 }).subarray(0, 65), "truncated"],
    ["a file cut inside a V4 header", () => bmp(ROWS, { header: 108 }).subarray(0, 121), "truncated"],
    ["a file cut inside a V5 header", () => bmp(ROWS, { header: 124 }).subarray(0, 137), "truncated"],
  ])("refuses %s", (_name, make, why) => {
    expect(() => decodeBmp(make())).toThrow(BmpError);
    expect(() => decodeBmp(make())).toThrow(`BMP: ${why}`);
  });
});
